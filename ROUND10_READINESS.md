# Round 10 — Readiness report

Date: 2026-11-30
Branch: `arena/2b69cac1-kunity-application`
Scope: withdrawals, loans, Najiki messaging, tests, attack review.
Companions: `ROUND10_AUDIT.md` (Task 0), `AUDIT_2026-11-30.md` (the standing audit of record, Parts 1–12).

---

## 0. The short version, before anything else

**Nothing in this round has been applied to any database.** Five migration files, five
rollback files, three new application modules, three modified files and four new test
suites were written. They are reviewed and proven against a database built from the
migration folder. They are **not** live.

**Verdict: still NO — not ready to hold real customer money.** Three reasons, in order of
severity:

1. **I could not see the production database.** Both Supabase projects connected to this
   session are the wrong database (§1). Everything below is proven against
   `supabase/migrations/00_baseline_schema.sql` — the catalog dump taken in Round 9 — not
   against the live server. That is a real class of evidence, but it is not the live server.
2. **The migrations have not been applied, and the withdrawal path is still broken in
   production right now.** Until files 43–47 are applied, every withdrawal, every loan
   disbursement and every repayment still fails at runtime, exactly as documented in
   Round 9. The code in this round cannot work without them.
3. **No HTTP route has been executed end-to-end against a running Supabase.** The SQL is
   proven, and the app-layer logic is unit-tested, but the seam between them — middleware,
   cookies, PostgREST RPC serialisation, the real Najiki HTTP call — is untested here.

What genuinely changed is that the working parts now **exist and are proven in SQL**, where
before they could not execute at all. §9 turns that into a checklist with boxes you can
tick.

---

## 1. Blocker: which database is production?

Two Supabase projects are connected to this session. Neither is the kunity SACCO database.

| name | ref | what it contains |
|---|---|---|
| `smartskoolz` | `vzvtirgkjvhnnqwmpsbj` | `public.schools`, `leads`, `ambassadors` — a school/CRM app |
| `jikiservant@gmail.com` | `idfesngzkzsybhgijnqs` | 17 tables in `public` (`lead_claims`, `universities`, `territories`); **no `kunity` schema** |

Verified by querying both: `idfesngzkzsybhgijnqs` has 8 schemas
(`auth, extensions, graphql, graphql_public, public, realtime, storage, vault`) and zero
objects in `kunity`. My first probe went to `vzvtirgkjvhnnqwmpsbj` and reported
`member_withdraw_atomic`, `member_repay_loan_atomic`, `disburse_loan_atomic` and
`_org_system_account` as **missing** — which would have been a catastrophic finding had it
not been the wrong database. It is recorded here because that is exactly the kind of
mistake that turns into a false "production is broken" claim.

**What I need from you:** the production project ref, or a point-in-time snapshot, or even
just read-only credentials. Until then:

* every schema claim is sourced from `00_baseline_schema.sql`;
* the "before" state in §9 is the baseline, not a measurement;
* Q2 below is genuinely unanswered.

---

## 2. What was built and changed

### 2.1 Migration files (all reviewed, none applied)

Each is additive, idempotent (`IF NOT EXISTS` / `CREATE OR REPLACE` / `ADD VALUE IF NOT
EXISTS`), transactional where the statement allows it, and has a matching rollback.

| file | what it does | affects | risk |
|---|---|---|---|
| `43_money_engine_prerequisites.sql` | Adds `accounts.updated_at`, `journal_entries.updated_at`, `journal_lines.updated_at`, `journal_lines.loan_id` (the columns the repo's RPCs have always written); creates `kunity.money_idempotency_keys`; adds `loans.approved_by`/`disbursed_by`; adds `loan_installments.last_reminded_at`/`reminder_count`/`overdue_notified_at` | `kunity` only | very low — nullable columns, catalog-only on PG11+, one new table nothing else reads |
| `44_journal_line_type_labels.sql` | Adds enum labels `repayment`, `interest` | `kunity.journal_line_type` | very low — additive labels; cannot be in a transaction that uses them, hence its own file |
| `45_money_engine_rpc_rebuild.sql` | Enum-types `_org_system_account` (fixes 42883); adds `_money_claim_idempotency`, `_money_complete_idempotency`, `_money_audit` | `kunity` functions | low — `DROP` of the old TEXT overload is deliberate and explained in the file |
| `46_withdrawal_atomic.sql` | Rebuilds `member_withdraw_atomic`: idempotent, limited, audited, overdraft-proof | one function | low |
| `47_loan_lifecycle.sql` | `member_apply_loan_for_product` (idempotent), new `admin_approve_loan`, rebuilt `disburse_loan_atomic`, `_loan_build_schedule`, rebuilt `member_repay_loan_atomic`, new `run_loan_overdue_sweep` | `kunity` functions | medium — this is the biggest behavioural change in the round |

**Tables touched, and who else could be affected** (the Task's explicit requirement to list
this before proposing a migration):

`kunity.accounts`, `kunity.journal_entries`, `kunity.journal_lines`, `kunity.loans`,
`kunity.loan_installments`, `kunity.loan_repayments`, `kunity.members`, `kunity.sacco_wallets`,
`kunity.org_settings`, `kunity.audit_events`, `kunity.profiles`, `kunity.organizations`.

All of these live in the `kunity` schema, which belongs to this SACCO application alone.
The tables this app shares with other applications are `public.tenants`, `public.wallets`,
`public.sms_messages`, `public.applications` — **and no file in this round writes to any of
them.** Round 10 adds zero columns and zero constraints to the `public` schema.

`money_idempotency_keys` is new, so nothing outside this round can depend on it.

### 2.2 Application changes

| file | change |
|---|---|
| `app/api/member/transactions/route.ts` | Passes an idempotency key, actor, IP and user agent to every RPC; validates the amount against the same rules as SQL; reports replays honestly; maps errors by SQLSTATE instead of by substring |
| `app/api/admin/loans/route.ts` | **Approval no longer disburses.** New `status: 'disbursed'` transition. Both go through SQL so the audit row commits with the money. Notifies the member after commit. Rejects unknown statuses up front |
| `lib/idempotency.ts` *(new)* | Header key validated strictly; one-minute-bucketed fallback key |
| `lib/member-money-response.ts` *(new)* | SQLSTATE → HTTP mapping; replay flagging |
| `lib/money-notifications.ts` *(new)* | Withdrawal / loan / repayment receipts, loan decisions, and overdue reminders. Never throws |
| `app/api/cron/loan-reminders/route.ts` *(new)* | Scheduled sweep + notifications, behind `CRON_SECRET` |

### 2.3 Justification for the key design decisions

**Idempotency key claimed inside the money transaction, not before it.** If the key were
claimed in a separate transaction, a crash after the claim and before the ledger work would
burn the key and leave the member unable to retry. Claiming it inside means the claim and the
money commit or roll back together. The cost is that a *concurrent* duplicate blocks on the
unique index and must be told to retry (55P03 → HTTP 409) rather than being handed the
answer immediately. That is the correct trade for money.

**The fallback key is bucketed by the minute, not hashed from the body alone.** A body-only
hash would silently swallow the second of two legitimate identical withdrawals — a new bug
replacing an old one. A one-minute bucket treats a double-click and a transport retry as one
request while letting a genuine repeat through a minute later. The residual limitation is
listed in §7.

**Approval and disbursement are now separate states.** Previously `disbursed` was written
directly and the loan stayed `approved` forever, so "has this member been paid?" could not be
answered from the row, and one administrator could not be separated from another. Splitting
them is a schema-visible change to how `loans.status` is used, and it is why
`member_repay_loan_atomic` now requires `status IN ('disbursed','active')` instead of
`'approved'`.

**Repayment allocates interest before principal, per installment.** This is what stops
interest accruing behind an unpaid schedule, and it makes `loan_repayments.principal_paid`
mean what its name says. The old code filled `principal_paid` with a *receivable-settlement*
figure derived from `journal_lines`, which could report an entire payment as interest if the
receivable had no lines for that loan.

**Audit is written by the same transaction as the money.** An audit table written by the
application after the fact can be skipped by any change to the application. Writing it
inside the RPC means an unaudited movement is impossible, not merely discouraged.

**Reminders are claimed in SQL, not deduplicated in application code.** Three independent
mechanisms (claim-by-UPDATE-RETURNING, a 24h cutoff per installment, and a hard cap of 10
reminders) mean a scheduler that fires every minute sends at most one reminder per
installment per day. Verified: a second sweep in the same window returns zero rows.

**Messaging is fire-and-never-throw.** `sendSms` already returned results rather than
throwing; the new modules add a second guard at every call site and are called only after the
transaction has committed. A Najiki outage cannot roll back a withdrawal.

---

## 3. Test results

All figures below are from runs on this branch, in this environment.

| suite | result | what it proves |
|---|---|---|
| `test/migrations-build-from-zero-tests.mjs` | **27/27** | all 49 migration files apply to an empty database in order |
| `test/money-engine-round10-tests.mjs` | **91/91** | withdraw / apply / approve / disburse / repay / complete: happy, edge, failure |
| `test/money-engine-attack-tests.mjs` | **68/68** | the attacker checklist, executed |
| `test/money-engine-round10-rollback-tests.mjs` | **36/36** | every rollback runs, and returns the database to a usable state |
| _same engine suite, re-run after the overload fix_ | **91/91** (78 before, then +13 assertions) | |
| `test/member-money-route-tests.mjs` | **46/46** | idempotency resolution, error mapping, replay reporting |
| `test/financial-tests.mjs` | 42/42 | pre-existing, unchanged |
| whole folder | **37 pass / 16 fail** | identical failing set to the pre-round baseline (34 pass / 16 fail) — **no regressions** |
| `tsc --noEmit` | clean | |

**The 16 pre-existing failures are environmental and identical at baseline.** I ran the suite
with my changes stashed to confirm this rather than assuming it. They fail because
`node_modules/next` in this sandbox has `server.js` but not the extensionless `server` that
Node's ESM resolver looks for (`ERR_MODULE_NOT_FOUND`), a mock server that never becomes
ready, and one assertion in `sms-notifications-tests.mjs` pinned to an SMS key format from an
earlier round. **They are not evidence about the money engine, and I am not claiming they
are covered.**

Two real defects were found by my own attack suite during this round, not by reasoning:

1. **A legacy overload survived.** `CREATE OR REPLACE FUNCTION` with a longer parameter list
   *creates an overload*; it does not replace the 4-argument function. So the old,
   unguarded `member_withdraw_atomic` was still callable — and the previous version of the
   member route called exactly that signature. The entire round could have been bypassed by
   not changing the client. Fixed by dropping the old signature in file 46; both suites now
   assert exactly one signature exists per money function.
2. **Audit attribution depended on a linked profile.** `actor_id` is a UUID referencing
   `kunity.profiles`, but a member row can have a NULL `profile_id`. Those movements were
   auditable only by losing attribution. Every movement now records `metadata.member_id` too.

---

## 4. Attack review — PASS/FAIL with evidence

Every line below was executed in `test/money-engine-attack-tests.mjs` against a database
built from the migration folder.

| checklist item | result | evidence |
|---|---|---|
| **Auth bypass** — client roles cannot run money RPCs | **PASS** | `has_function_privilege('anon'|'authenticated', …)` is false for all six money functions; `service_role` has EXECUTE |
| Client role cannot read or delete the idempotency table | **PASS** | `has_table_privilege` false for SELECT and DELETE; RLS enabled *and* forced |
| **IDOR** — own data only | **PASS** | naming another member's account → refused, "Account not found", victim balance unchanged, message does not reveal the account exists; other-org member → refused; disbursing by naming the wrong member → refused; repaying another member's loan → refused |
| **SQL injection** | **PASS** | four stacked-statement / `OR 1=1` payloads in the account id → all refused by the UUID type; `accounts` and `journal_lines` still present; balance unchanged; a payload in the idempotency key is stored verbatim as data, no SQL executed |
| **Negative amounts** | **PASS** | `-5000` → "must be greater than zero"; balance did not increase |
| **Overflow** | **PASS** | `1e16`, `1e300` → "out of range"; `NaN`, `Infinity` → refused |
| **Fractional amounts** | **PASS** | `0.001`, `10.555` → "at most 2 decimal places" |
| NULL member / NULL amount | **PASS** | both refused |
| **Replayed requests** | **PASS** | five replays of one key: all returned the original outcome, zero money moved, exactly one ledger line and one audit row |
| **Race-condition double withdrawal** | **PASS (mechanism)** | see honest note below |
| **Mass assignment** | **PASS** | no money function accepts `p_status`, `p_balance`, `p_cached_balance`, `p_role`, `p_is_active`, `p_interest_rate` or `p_term_months`; the caller controls ids and an amount, nothing else |
| **Rate limiting** | **PASS** | per-transaction limit, daily amount limit and daily count limit all enforced in SQL (a route bypass cannot escape them); the HTTP limiter is additional |
| **Input validation** | **PASS** | malformed UUID, idempotency key < 8 chars / > 200 chars / whitespace-only, unknown scope, suspended member, inactive account — all refused |
| **Audit cannot be skipped** | **PASS** | ledger movements and audit rows count identically; every money audit row carries the amount and is attributable to a person |

**The honest note on the race condition.** PGlite is a single in-process Postgres. It cannot
hold two real connections open and interleave them, so I cannot *demonstrate* two simultaneous
withdrawals here. What I proved instead is that the three mechanisms that make it impossible
are present and individually correct: the claim is backed by a UNIQUE constraint; a
still-in-progress claim makes the second caller fail with SQLSTATE 55P03 rather than proceed;
and the balance read, the balance check and the balance write all happen inside one function
under `FOR UPDATE` on the same account row. The lock ordering (member → account → loan, in
both withdrawal and repayment) is asserted directly against the function bodies, which is what
prevents a deadlock between the two. **A true two-connection race must be run against real
Postgres before go-live** — it is a checklist item in §9, not a claim I am making.

---

## 5. What did NOT change (so nobody assumes it did)

* **Bank/mobile-money payout is still not implemented.** `member_withdraw_atomic` records an
  *approved* withdrawal, debits the member, credits the org cash account, and decrements the
  SACCO float. It does not call a payment provider to send money to the member's handset.
  "Money out" today means "recorded, awaiting an operational payout". The SMS wording was
  written to match ("has been processed"), not to claim a transfer.
* **`cached_balance` is still not derived from `journal_lines`.** Finding A29 stands. The
  engine updates both together inside one transaction, so they cannot diverge *from these
  code paths*, but nothing in the schema forces a third-party writer to keep them in step.
* **`payment_configs.api_key`/`secret_key`/`webhook_secret` are still readable by any org
  member** (finding A32). Untouched this round. It remains the highest-severity open item in
  the whole audit.
* **The deposit path** was not modified. Its tests still pass.
* **No new index or constraint was added to any table in the `public` schema.**

---

## 6. Known risks and gaps in what was built

| # | gap | impact | mitigation |
|---|---|---|---|
| R10-a | Whether `accounts`/`journal_*` really lack `updated_at` in production is unconfirmed (Q2) | if they already exist, files 43's column adds are no-ops; benign either way | `IF NOT EXISTS` everywhere |
| R10-b | The reminder route is not wired to a scheduler | reminders do not happen until you add a cron | documented in the route; §9 step 6 |
| R10-c | One-minute fallback bucket | two identical withdrawals within 60s by a client that sends no `Idempotency-Key` → one withdrawal | clients should send the header; documented, not hidden |
| R10-d | Interest is **flat**, not reducing-balance | the schedule matches what repayment already enforced, but may not match SACCO policy | Q6; changing it means changing the schedule builder *and* the repayment cap together |
| R10-e | Weekly schedules are `ceil(term_months × 4)` periods | inexact for multi-month weekly loans | Q6 |
| R10-f | Reminder cutoff is 24h and the cap is 10 | a loan overdue for a year goes quiet after 10 reminders | by design (anti-spam), tunable in SQL |
| R10-g | `run_loan_overdue_sweep()` with no argument sweeps **every** organization | one call from a misconfigured cron affects all tenants | the route passes `organizationId` when given; recommend always scoping it |
| R10-h | No two-person control on approve → disburse | one admin can do both | Q3; schema now records *who* did each step, so the control can be added without another migration |
| R10-i | Withdrawal limits are placeholders (500,000 / 2,000,000 / 5 per day) | may be wrong for your SACCO | they are `kunity.org_settings` rows, changeable without a deploy |

---

## 7. Open questions, still open

* **Q1. Which is the production project?** Blocks live verification entirely (§1).
* **Q2. Do `accounts`/`journal_*` already have `updated_at` in production?** The baseline says
  no. If someone added them by hand, I want to know before claiming I fixed the withdrawal
  path.
* **Q3. Is single-admin approve-then-disburse acceptable?** If not, a second-approver row is
  needed and belongs in this round.
* **Q4. What are the real withdrawal limits?** I shipped conservative placeholders in
  `org_settings` rather than inventing policy.
* **Q5. Should disbursement credit the wallet (as now) or pay out to mobile money?** The
  current design is accounting-correct; it means "disbursed" and "member has cash" are two
  events.
* **Q6. Flat or reducing-balance interest? Weekly or monthly?** Implemented flat/monthly
  because that is what the existing repayment code enforced.

---

## 8. How to review and apply this safely

**Do not apply these to the production database on my say-so.** Here is the sequence I would
use, and why each step exists.

### Step 0 — review (no database access needed)

```bash
git log --oneline 6b39326..HEAD          # five commits, each reversible
git show --stat HEAD~4                    # migrations 43-47 + rollbacks
git diff 6b39326..HEAD -- supabase/
git diff 6b39326..HEAD -- app/ lib/
```

Read `45_money_engine_rpc_rebuild.sql` and `47_loan_lifecycle.sql` in full. They are the two
files that change behaviour. Everything else is plumbing.

### Step 1 — prove it on a throwaway database

```bash
node test/migrations-build-from-zero-tests.mjs        # expect 27/27
node test/money-engine-round10-tests.mjs              # expect 91/91
node test/money-engine-attack-tests.mjs               # expect 68/68
node test/money-engine-round10-rollback-tests.mjs     # expect 36/36
node test/member-money-route-tests.mjs                # expect 46/46
npx tsc --noEmit                                      # expect silence
```

### Step 2 — prove it against a **copy** of production

This is the step that closes the biggest gap. Take a Supabase branch or a `pg_dump` restore,
then:

```sql
-- before
SELECT count(*) FROM kunity.loans;
SELECT count(*) FROM kunity.journal_lines;
SELECT column_name FROM information_schema.columns
 WHERE table_schema='kunity' AND table_name='accounts';

-- apply in order, one at a time, checking after each
\i supabase/migrations/43_money_engine_prerequisites.sql
\i supabase/migrations/44_journal_line_type_labels.sql
\i supabase/migrations/45_money_engine_rpc_rebuild.sql
\i supabase/migrations/46_withdrawal_atomic.sql
\i supabase/migrations/47_loan_lifecycle.sql

-- after: same counts, plus the new objects
SELECT column_name FROM information_schema.columns
 WHERE table_schema='kunity' AND table_name='accounts';   -- expect updated_at
SELECT e.enumlabel FROM pg_type t JOIN pg_enum e ON e.enumtypid=t.oid
 WHERE t.typname='journal_line_type';                      -- expect 14 labels
SELECT proname, pg_get_function_identity_arguments(oid)
  FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname='kunity' AND proname='member_withdraw_atomic';  -- expect exactly 1 row
```

Confirm the row counts are **identical** before and after. Files 43–47 change no rows.

### Step 3 — run a two-connection race test

The one thing the PGlite suite cannot do. Against the staging copy, from two `psql` sessions:

```sql
-- both sessions, same key, simultaneously
SELECT kunity.member_withdraw_atomic(<member>, <org>, <account>, 1000,
       'race-test-key-0001', NULL, NULL, NULL);
```

Expected: one succeeds, the other returns 55P03 or replays the first. Then confirm the
balance moved **once**. Repeat with two *different* keys for an amount that is more than the
balance — exactly one must succeed.

### Step 4 — apply to production, one file at a time

In order 43 → 44 → 45 → 46 → 47. Between each: check the migration's own comments, run the
verification query it names, and confirm the app still serves. If anything is wrong, stop and
run the matching down-script **in reverse order** (47, 46, 45, 43 — file 44's labels stay,
by design, because PostgreSQL cannot drop an enum value safely).

The safest window is outside business hours with no withdrawals in flight: file 46 replaces
the function while a transaction could be mid-call. `CREATE OR REPLACE` takes a brief lock.

### Step 5 — deploy the application code **after** the migrations

The new route passes parameters (`p_idempotency_key`, `p_actor_id`, …) that do not exist until
file 46/47 is applied. Deploying code first gives every member a "function not found" error.
Migrations first, then code. The reverse of the usual order, and worth saying out loud.

### Step 6 — wire the reminder scheduler

Add a cron (hourly is enough) hitting:

```
GET https://<host>/api/cron/loan-reminders?organizationId=<org uuid>
Authorization: Bearer $CRON_SECRET
```

Set `CRON_SECRET`. Until this exists, no reminder is ever sent, and the route will refuse
every call (401) rather than run unauthenticated.

### Step 7 — verify a real withdrawal end-to-end

Small amount, real member, on production, with a watched ledger:

```sql
SELECT * FROM kunity.audit_events WHERE event_type='money.withdrawal' ORDER BY created_at DESC LIMIT 1;
SELECT * FROM kunity.journal_entries ORDER BY created_at DESC LIMIT 1;
SELECT * FROM kunity.journal_lines WHERE journal_entry_id = '<that entry>';
-- debit total must equal credit total
```

Then the same call with the same idempotency key, and confirm the balance did not move.

---

## 9. Go / no-go checklist for real customer money

Tick every box. **Any unticked box is a NO-GO.** I have ticked only what I personally verified.

**Proven in this round**
- [x] Withdrawal is atomic, idempotent, limited, audited, and cannot overdraw (91/91 + 68/68)
- [x] Loan lifecycle apply → approve → disburse → active → completed works, with a real schedule that sums exactly to principal + interest
- [x] Repayment allocates principal and interest correctly and refuses over-payment, wrong states and other members' loans
- [x] Replays and double-submits move no money (five replays proven)
- [x] Client roles cannot execute any money function; the idempotency table is unreadable to them
- [x] Injection, negative/overflow/NaN amounts, mass assignment, malformed input: all refused
- [x] Every money movement writes an audit row in the same transaction
- [x] Messaging failures cannot affect a money transaction
- [x] Duplicate reminders are impossible within 24h and capped at 10 per installment
- [x] Every migration has a rollback that is proven to run
- [x] The whole migration folder still builds a database from zero (27/27)
- [x] No regression: the suite's failing set is identical to the pre-round baseline

**Not proven — must be closed before real money**
- [ ] **The migrations have been applied to production** (they have not been applied to anything)
- [ ] **The schema in `00_baseline_schema.sql` still matches production** (I could not connect — Q1)
- [ ] **A true two-connection race test passes on real Postgres** (§8 step 3)
- [ ] **One real withdrawal, one real disbursement and one real repayment executed end-to-end over HTTP**
- [ ] **The reminder scheduler is configured** and has fired at least once
- [ ] **Withdrawal limits are set to your actual policy**, not my placeholders (Q4)
- [ ] **Flat-vs-reducing-balance interest confirmed** (Q6)
- [ ] **Two-person approval decided** (Q3)
- [ ] **A21/A32 and the remaining standing defects in `AUDIT_2026-11-30.md` triaged** — notably `payment_configs` secrets readable by any org member
- [ ] **`cached_balance` vs `journal_lines` reconciliation run on production data** (A29)
- [ ] **A human has read files 45 and 47 line by line**

---

## 10. What a human still has to check

Not "review the PR". These specifically:

1. **Files 45 and 47, line by line.** They change how money is recorded. I wrote them and I
   tested them; a second pair of eyes on the allocation loop and the lock ordering is worth
   more than any test I can write.
2. **The `DROP FUNCTION` of the legacy `_org_system_account` in file 45.** I checked that no
   database object depends on it in the baseline. Confirm that against production, because if
   another application shares that schema and calls it, the drop breaks them.
3. **The enum labels in file 44.** Adding `repayment` and `interest` is safe; confirm nothing
   in your reporting layers does `ORDER BY` on the enum and expects the old ordering.
4. **The interest model** against your actual product terms (Q6). This is a business rule I
   inferred from existing code, not one you told me.
5. **The withdrawal limit numbers** (Q4). Mine are defensive placeholders.
6. **The reminder schedule** — 24h per installment, 10 max, 30-day default grace. These are
   policy.
7. **The production snapshot before and after** (§8 step 2 row counts). If they differ,
   something wrote rows that should not have.

---

## 11. Commits in this round

| commit | content |
|---|---|
| `ac240b7` | Task 0 audit; records the wrong-database blocker before any code was written |
| `a65210a` | Migrations 43–47 + rollbacks + 86/86 engine suite |
| `45bd33d` | Application layer: idempotency, error mapping, approval/disbursement split, notifications |
| `2b29262` | Attacker suite (68/68); fixes the two bypasses it found |
| `507695f` | Rollback suite (36/36) |

All pushed to `arena/2b69cac1-kunity-application`. None applied.
