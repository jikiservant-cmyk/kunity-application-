# Round 10 — Task 0: Audit of the money and messaging paths

Date: 2026-11-30
Branch: `arena/2b69cac1-kunity-application`
Scope: withdrawals, loans, messaging. Read-only. **No code or schema was changed in this task.**
Companion documents: `AUDIT_2026-11-30.md` (Parts 1–12, the standing audit of record).

---

## 0.1 What I could and could not verify, before anything else

**Blocker, stated up front: I cannot see the production database from here.**

Two Supabase projects are connected to this session. Neither is the kunity SACCO database:

| project | ref | what it actually is |
|---|---|---|
| `smartskoolz` | `vzvtirgkjvhnnqwmpsbj` | a school/CRM app: `public.schools`, `leads`, `ambassadors`. No `kunity` schema. |
| `jikiservant@gmail.com` | `idfesngzkzsybhgijnqs` | 17 tables in `public` (`lead_claims`, `universities`, `territories`). **No `kunity` schema at all.** |

I confirmed this the hard way. My first probe against `vzvtirgkjvhnnqwmpsbj` came back
showing `kunity.member_withdraw_atomic`, `member_repay_loan_atomic`, `disburse_loan_atomic`
and `_org_system_account` as **missing**, which would have been an alarming finding. It was
not a finding: it is the wrong project. Against `idfesngzkzsybhgijnqs` the `kunity` schema
does not exist either (8 schemas: `auth, extensions, graphql, graphql_public, public,
realtime, storage, vault`).

**Consequence for the rest of this round.** Every schema statement below is from
`supabase/migrations/00_baseline_schema.sql`, the catalog dump committed in Round 9, which is
the repository's production-faithful reference. Where a conclusion depends on the live
database specifically — and several do — it is marked **[needs prod confirmation]** and is
listed again in §0.7. I am not going to write a migration on top of a schema I have not seen.

I also did **not** apply anything. No DDL, no DML.

---

## 0.2 Current structure

Next.js App Router, 24 API routes, Supabase (Postgres 17) split across two schemas:
`kunity` (SACCO financial core) and `public` (tenancy, SMS wallet, auth-adjacent helpers).

Money-bearing tables in `kunity`, per the baseline:

| table | columns that matter | notes |
|---|---|---|
| `accounts` | `id, organization_id, member_id, account_category, code, name, cached_balance, is_system, is_active, deleted_at` | member wallets are `account_category='liability'`; **no `updated_at`** |
| `journal_entries` | `id, organization_id, reference, entry_date, source_module, created_by, created_at` | **no `updated_at`** |
| `journal_lines` | `journal_entry_id, account_id, member_id, line_type (enum), debit, credit, created_at` | **no `updated_at`, no `loan_id`** |
| `loans` | `principal, interest_rate, term_months, status (enum `loan_status`), application_date, approval_date, disbursement_date, ...` | has `updated_at` |
| `loan_installments` | `loan_id, due_date, principal_due, interest_due, total_due GENERATED, paid_principal, paid_interest, status text CHECK(pending/paid/overdue/partially_paid)` | **exists; nothing in the codebase ever inserts into it** |
| `loan_repayments` | `organization_id, loan_id, journal_entry_id, member_id, principal_paid, interest_paid, total_paid, repayment_date` | exists; **no `created_at` consumer, no schedule link** |
| `loan_penalties` | penalty schedule | exists; unused by code |
| `sacco_wallets` | `organization_id, balance, sms_rate` | the SACCO float; decremented on withdrawal |
| `audit_events` | `organization_id, actor_id, event_type, entity_type, entity_id, description, metadata jsonb, ip_address, user_agent` | **exists and is correct**; money paths never write to it |

`journal_line_type` enum, live labels: `deposit, withdrawal, loan_disbursement,
repayment_principal, repayment_interest, penalty, fee, share_contribution,
share_withdrawal, transfer, reversal, other`. Note what is **absent**: `repayment`, `interest`,
`activation`, `loan_repayment`. Migration 22 writes `'repayment'` and `'interest'`; migration 27
writes `'activation'`. Defects #7 and #9 from Part 12 remain.

`loan_status` enum: `pending, approved, disbursed, active, completed, defaulted, written_off`.
The code uses only `pending`, `approved`, `completed`; **`disbursed`, `active`, `defaulted`
are never written by anything.**

---

## 0.3 How messaging works (Najiki, as actually implemented)

It is not an SDK. It is one 407-line module, `lib/sms.ts`, called from three places.

**Send path.**
1. `normalizeUgandanPhone()` (`lib/validators.ts`) → reject if invalid.
2. Resolve `public.tenants.application_id` by `tenant_id` (best-effort, `try/catch`).
3. Resolve the template: `public.sms_templates` where `event_code = X` OR `event_type = X`,
   with the event code sanitised to `/[^A-Za-z0-9_-]/` (so it can't rewrite a PostgREST
   `.or()` filter). Falls back to the caller's literal `message`. Interpolation is
   single-pass (`interpolateTemplate`), so a member's name cannot inject another field.
4. `smsSegments()` computes real GSM-7/UCS-2 segment count. Cost = `segments × rate`.
5. Wallet = `public.wallets` by `tenant_id`; auto-provisions at `balance 0, sms_rate 50.00`
   and re-fetches on a unique-violation race (FIN-29). The rate is sanitised: non-finite or
   `<= 0` falls back to 50 (FIN-28).
6. **Insufficient funds → insert `sms_messages` with `status:'failed'`, cost 0, return
   `{success:false}`.** No throw.
7. `debit_sms_wallet(p_wallet_id, p_amount, p_idempotency_key, p_tenant_id, p_description)`
   where the key is `debit_${callerKey || randomUUID()}`. Deliberately **not** derived from
   message content (FIN-32): a content hash makes a genuine second identical message look
   like a replay and it goes out uncharged.
8. `POST ${normalizeNajikiBaseUrl(NAJIKI_API_URL)}/api/messaging/send` with
   `Authorization: Bearer NAJIKI_API_KEY`, body `{applicationCode, tenantCode, to, message,
   eventType, idempotencyKey}`, `AbortSignal.timeout(10000)`. The caller's key is sent as
   `Idempotency-Key` **and** `idempotencyKey`, so Najiki deduplicates independently of us.
9. Success → link `wallet_transactions.description = najiki_sms:<smsId>` (so a later
   `SMS_DELIVERY_UPDATE: failed` webhook can find and refund the debit), insert
   `sms_messages` row with `status:'sent'` and `provider_message_id`.
10. Failure → **refund only on `HTTP_4xx`.** Network timeouts and `5xx` are *not* refunded
    because the message may still have been accepted. Refund uses
    `refund_sms_wallet(..., p_debit_reference)` keyed to the debit.

**The good news for this round's Task 2 requirement, "messaging failure must never break a
money transaction":** `sendSms` never throws — every branch returns a result object — and
both existing call sites additionally wrap it in `try/catch`. The deposit webhook calls it
after the ledger commit, inside its own `try`, and logs `⚠️ Failed to dispatch` on error. So
the "never break a money transaction" property already holds and is easy to keep.

**What messaging does *not* have.**

| Requirement (Task 2) | State |
|---|---|
| deposit confirmation | **exists**, `DEPOSIT_ALERT` / `ACTIVATION_RECEIPT`, sent from `app/api/webhooks/najiki/route.ts:442` |
| welcome | **exists**, `eventType: 'WELCOME'`, keyed `welcome-${memberId}`, fired from `app/api/auth/profile/route.ts:63` on application receipt only — never on activation |
| withdrawal confirmation | **does not exist.** `app/api/member/transactions/route.ts` never imports `lib/sms.ts`. |
| loan status updates | **does not exist.** `LOAN_APPROVED` / `LOAN_REJECTED` are declared in `lib/sms-templates.ts` and used by **nothing**. `app/api/admin/loans/route.ts` sends no SMS at all. |
| loan due / overdue reminders | **does not exist.** There is no scheduler, no cron route, and no code anywhere that reads `loan_installments` — the table that would drive a reminder is never written. Grep for `overdue`/`reminder` across `app/` and `lib/` returns nothing. |
| retry safety | per-call `idempotencyKey` supports it; `public.sms_idempotency_keys` (migration 32) exists as the claim table, used by the SMS top-up/broadcast paths |
| delivery status logging | `sent` and `failed` are logged; the webhook path can flip a debit to refunded |

So Task 2 is mostly **new work**, not repair — and it depends on Task 1 producing loan
state transitions worth notifying about.

---

## 0.4 What exists for deposits, withdrawals, loans

### Deposits — sound, previously proven
Webhook → `kunity.process_najiki_webhook()` (migrations 36/39/40 supersede 27). Balanced
journal, credits the member's active savings account, idempotent on replay, rejects
amount/payload mismatch, `payment_requests.internal_reference` is unique (migration 42),
fee income account provisioned (40). Only `authenticated` can read. This is the one path
Part 12 called proven. Not re-audited here.

### Withdrawals — a single endpoint, and the SQL is correct where it is not missing
`app/api/member/transactions/route.ts` is the **only** member money-movement endpoint.
`action: 'withdraw'` → `member_withdraw_atomic(p_member_id, p_organization_id, p_account_id,
p_amount)`, and **the member id and org id come from the session-resolved `kunity.members`
row, never from the request body** — so IDOR on the nominal owner is not possible. The
account and loan ids *are* caller-supplied UUIDs, but both RPCs re-scope them by `member_id
AND organization_id` under `FOR UPDATE`, so a foreign account id returns "Account not found".

The live definition (migration 21, superseding 16) is, on its own terms, correct:
locks `members` and requires `status='active'` (FIN-08); locks `accounts` by
`id + member_id + organization_id` and requires `is_active`; refuses `cached_balance <
amount`; decrements the balance; posts a balanced entry — Dr member wallet (normal balance
side), Cr the org cash account resolved by `_org_system_account('SYS-WALLET-01', ...)`;
decrements `sacco_wallets` (inserting a negative row if none exists); `REVOKE`s from
`PUBLIC, anon, authenticated`, grants only `service_role`.

**It cannot run.** It writes `updated_at` on `accounts`, `journal_entries` and
`journal_lines`, and `loan_id` on `journal_lines`; none of those columns exist in the
baseline. That is defect #6. `_org_system_account` takes `p_category TEXT` and compares it
to an `account_category` enum column, so the lookup raises `operator does not exist` — defect #8.
So the withdrawal path is *three* defects away from working, and every one of them fails at
runtime, not at deploy time.

**Missing regardless of those defects:**
- No idempotency key. A double-submit or a client retry withdraws twice. The 30-per-window
  rate limiter does not help: two requests in the same second both pass.
- No withdrawal limits (per-transaction, per-day, or percentage of balance).
- No audit write. `audit_events` exists and is unused by this route.
- No SMS.
- No reserve/available distinction: `cached_balance` is the only guard, and A29 stands —
  `cached_balance` is not derived from `journal_lines`, so the two can disagree.

### Loans — one endpoint, one admin endpoint, no lifecycle
- **Application**: `member_apply_loan_for_product` (migration 29, supersedes 28). Good
  hygiene: finite-positive amount (rejects `NaN`/`Infinity` via a text cast), membership
  must be `active`, product must be active and belong to the org, min/max principal enforced,
  insert as `status='pending'`. `FOR SHARE` on member and product. It does **not** check for
  an existing open loan, does not check membership tenure, and does not check savings history.
- **Approval + disbursement**: `app/api/admin/loans/route.ts` → `disburse_loan_atomic`
  (migration 21). Tenant-scoped via `assertTenantMatch`, borrower-match check, `FOR UPDATE`
  on the loan, `status <> 'pending'` refused (so `approved` cannot re-disburse), amount must
  equal `principal` exactly. It credits the member wallet and debits a loan receivable —
  correctly *not* touching the float (FIN-20). Same two blocking defects: phantom
  `updated_at`/`loan_id` columns, and `_org_system_account` type mismatch.
- **Disbursement leaves the loan in `status='approved'`, not `'disbursed'`**. `approved`
  therefore means "approved and disbursed", which is why `member_repay_loan_atomic` requires
  `status = 'approved'`. The enum has `disbursed` and `active` and never uses them, and
  `disbursement_date` is never set.
- **Repayment**: `member_repay_loan_atomic` (migration 22). Locks member, account, loan;
  requires active membership, active account, sufficient balance, `status='approved'`;
  caps the payment at `principal + principal*rate/100 − already_paid`; journals Dr member /
  Cr receivable + Cr interest income (FIN-21, correct — a wallet repayment moves no cash);
  marks the loan `completed` when fully paid. Two defects block it: `'repayment'` and
  `'interest'` are not enum labels (#7, raises `22P02`), plus the phantom columns.
  **It also mis-states principal vs interest** in `loan_repayments`: `principal_paid` gets
  `v_to_receivable` (which is a *receivable-settled* figure derived from journal lines) and
  `interest_paid` gets the remainder. If `_org_system_account` ever resolved a receivable
  with no lines for this loan, `v_to_receivable` is 0 and the whole payment is booked as
  interest. `total_paid` is never set.
- **No repayment schedule is ever created.** `loan_installments` is never inserted into by any
  migration or route. So there is nothing to remind against, and no per-installment
  `paid_*` accounting.
- **No overdue state.** Nothing sets `loan_installments.status='overdue'` or
  `loans.status='defaulted'`. No cron.
- **Authorization on the admin side is role-blind.** `verifyAdminAndTenant` checks the caller
  is an admin *of that tenant*; it does not require a loan-officer-or-above role, and this
  app has no two-person rule — the same admin can approve and disburse. Whether that is
  acceptable is a policy question, not a bug, but it must be stated (open question Q3).

---

## 0.5 Findings carried into Tasks 1–3

Ranked by what would actually take money.

| # | finding | where | severity |
|---|---|---|---|
| R10-1 | No idempotency key on withdraw / loan-apply / repay. Retry or double-click moves money twice. | `app/api/member/transactions/route.ts` | **high** |
| R10-2 | Withdraw and repay cannot execute at all — phantom `updated_at` on `accounts`/`journal_*`, phantom `journal_lines.loan_id` | migrations 16/21/22 | **high** (functional) |
| R10-3 | `_org_system_account(p_category TEXT)` vs `account_category` enum → 42883 on every call | migration 21:65 | **high** (functional) |
| R10-4 | `'repayment'` / `'interest'` / `'activation'` are not `journal_line_type` labels → 22P02 | migrations 21/22/27 | **high** (functional) |
| R10-5 | No audit row for any member money movement; `audit_events` exists | route + RPCs | **high** (compliance) |
| R10-6 | No withdrawal limit of any kind | route | **medium** |
| R10-7 | Loan disbursement never sets `status='disbursed'`/`disbursement_date`; enum labels unused | migration 21 | **medium** |
| R10-8 | `loan_repayments.principal_paid` is a receivable figure, `total_paid` never set — misreports principal vs interest | migration 22 | **medium** |
| R10-9 | No repayment schedule; `loan_installments` never written | nowhere | **medium** |
| R10-10 | No overdue/defaulted transition, no reminder job | nowhere | **medium** |
| R10-11 | No SMS on withdrawal, loan decision, or repayment | route, admin route | **medium** |
| R10-12 | Service-role client for every RPC: RLS is bypassed, all safety rests on RPC internals. Defensible (RPCs `REVOKE` from clients) but it means a mistake in one RPC is unmitigated. | route | **low** (accepted design, documented) |
| R10-13 | `verifyAdminAndTenant` is not role-specific; single-admin approve+disburse | admin route | **low** (policy) |

---

## 0.6 Plan for Tasks 1–3, given the above

Order matters: SQL first, because the app code is meaningless until the RPCs can run.

1. **Migration 43 — `43_loan_lifecycle_and_audit.sql`, additive and idempotent.**
   - `ALTER TABLE kunity.accounts / journal_entries / journal_lines ADD COLUMN IF NOT EXISTS
     updated_at timestamptz` and `journal_lines ADD COLUMN IF NOT EXISTS loan_id uuid`.
     Additive, nullable, harmless to other apps. **These are the columns the repo's own RPCs
     already assume** — this is closing a repo/production divergence, not new design.
     `journal_lines.loan_id` gets an FK to `loans(id)` only if no orphans exist; otherwise
     plain column + index.
   - `ALTER TYPE kunity.journal_line_type ADD VALUE IF NOT EXISTS 'repayment' / 'interest'`
     — **must be a separate file** (see note below).
   - New `kunity.loan_schedule` writer function and a backfill that is **opt-in per loan**,
     never a blanket `UPDATE`.
   - No drops, no renames, nothing that other apps reference.

   > **Postgres constraint that shapes the plan:** `ALTER TYPE ... ADD VALUE` cannot be used
   > in the same transaction as a statement that *uses* the new label (SQLSTATE 55P04) on
   > PG ≤ 11; PG 12+ relaxes it but the label still cannot be used in the *same* transaction
   > that adds it. So the enum change must be its own migration, committed before anything
   > referencing it.

2. **Migrations 44/45 — corrected RPCs.** `CREATE OR REPLACE` of
   `_org_system_account` (enum-typed first arg, or an overload), `member_withdraw_atomic`,
   `member_repay_loan_atomic`, `disburse_loan_atomic`, with: an `idempotency_keys` table
   consulted inside the transaction; advisory or row locks where the current order can
   deadlock; correct principal/interest split from `loan_installments`; `disbursed` status and
   `disbursement_date`; and an `audit_events` insert **in the same transaction** as the money,
   so an audited movement and an unaudited movement cannot both exist.

3. **App layer.** An `Idempotency-Key`-honouring wrapper on the member route; per-day
   withdrawal limits from a settings table (additive) with a safe default; loan decision SMS
   fired *after* commit and *never* awaited in a way that can fail the response; a reminder
   job as a route that must be invoked by an external scheduler (not silently assumed).

4. **Tests.** New PGlite suites for withdraw/apply/approve/repay happy + edge + attacker,
   including double-submit, concurrent withdraw, over-repay, repay-a-pending-loan,
   foreign-account IDOR, negative/overflow/NaN amounts, and replayed idempotency keys.

5. **Readiness report** as a new part of `AUDIT_2026-11-30.md`, with a per-item go/no-go.

**Every migration file ships with a matching `supabase/rollbacks/43_...down.sql`** and states
which other tables/apps it touches. Nothing gets applied by me.

---

## 0.7 Open questions — I am not guessing on these

- **Q1. Where is the production kunity database?** I need its ref (or a read-only connection)
  to confirm the baseline still matches and to verify before/after. Until then all schema
  work is against the committed baseline, and the readiness verdict says so.
- **Q2. Are `accounts`/`journal_*` really missing `updated_at` in production today?** The
  baseline says yes. If a previous round added them by hand, the migration is a no-op
  (`IF NOT EXISTS`) and harmless — but the answer changes what I claim.
- **Q3. Is single-admin approval + disbursement acceptable policy?** If a second approver is
  required, that is a schema change (an approval row) and belongs in this round, not later.
- **Q4. What are the real withdrawal limits?** Per transaction, per day, per product,
  percentage of balance? I will ship a conservative default behind a settings row and mark it
  as a placeholder rather than invent a business rule.
- **Q5. Should a disbursement credit the member's wallet (as now) or pay out to mobile money
  directly?** The current design is internal — the member then withdraws. That is
  accounting-correct and I will keep it, but it means "loan disbursed" and "member has cash"
  are two distinct events, and the SMS wording must not conflate them.
- **Q6. Interest model**: `principal + principal*rate/100` is flat interest over the whole
  term with no time dimension. For a schedule I need to know whether that is intended
  (flat) or whether reducing-balance is expected. I will implement flat to match what
  repayment already enforces, and say so.
