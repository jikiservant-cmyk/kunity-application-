# Round 17 — NaJiki payload conformance, and connecting the loans

Branch `arena/2b69cac1-kunity-application`, commit `780c64c` (on top of round 16 `b48bf44`).

Everything here was read from Najiki's own source (`src/lib/schemas.ts`,
`payout-handler.ts`, `payout-security.ts`, `payment-intent-handler.ts`,
`src/lib/constants.ts`) and checked against the **live** database
(`vzvtirgkjvhnnqwmpsbj`), not assumed.

---

## The headline: a loan repayment was being collected and thrown away

`kunity.process_najiki_webhook` — the function that records every NaJiki
notification — contained this:

```sql
IF NOT v_is_activation AND v_type NOT IN ('deposit', 'buy_sms') THEN
  RETURN ... 'Unrecognized payment type - held for review'
```

Meanwhile NaJiki has `loan_repayment` as an **active** payment type for the
`sacco` application. Verified live in `public.payment_types`:

| application | payment types |
| --- | --- |
| `sacco` | `account_activation`, `BUY_SMS`, `deposit`, `loan_repayment` |

So the sequence was: member pays a loan instalment by mobile money → NaJiki
takes the money → NaJiki POSTs the completion → Kunity's webhook answers **409**
→ NaJiki treats 4xx as permanent and does not retry → **no journal entry is
ever written**. The money was collected and never recorded. That is the
"connect the loans" gap, and it was not theoretical.

**Fixed.** `loan_repayment` is now posted: cash → loan receivable (principal)
and interest income, oldest instalment first, interest before principal — the
same allocation rule as `member_repay_loan_atomic`.

The member's wallet is deliberately **not** touched. A repayment is cash in, not
a deposit followed by a debit; crediting the wallet and then debiting it again
would be two movements that net to nothing and leave a wrong balance in between.

An overpayment credits the excess to savings and says so in `loan_note`, so the
entry still balances. (My first attempt at this left the entry unbalanced —
debit 900, credit 500 — which I caught by asserting debits = credits in the live
test. It is now 900/900.)

---

## Payload mismatches, deposit side

Three real defects, all of which would have failed or misposted live money.

**1. The tenant code was being sent as the organization uuid.**

```ts
let tenantCode = finalOrganizationId;   // <-- a uuid
if (tenantData?.code) tenantCode = tenantData.code;
```

`public.tenants.id` is `text` and holds the Kunity organization uuid; `.code`
holds the short code NaJiki requires. Verified live:

| Kunity organization | `organizations.code` | NaJiki `tenants.code` |
| --- | --- | --- |
| `k-unity-sac` | `k-unity-sac` | **`kun-sac`** |
| `lun-sac` | `lun-sac` | `lun-sac` |

So whenever the lookup missed, Kunity sent a uuid that NaJiki cannot resolve —
and for the `sacco` application (`TENANT_CREDENTIALS_REQUIRED_APP_CODES`) an
unknown tenant is a hard 400/404, not a silent default. Note also that the two
codes genuinely differ for the main SACCO, so "just use the org code" is not a
fix either.

Now: one resolver for the whole app (`lib/payments/tenant-code.ts`) —
`org_settings['najiki.tenant_code']` → `public.tenants.code` → org code, and an
unresolved tenant is a **refusal**, never a guess. Same fix applied to the SMS
top-up route, which had the identical fallback.

**2. A plain deposit defaulted to `account_activation`.**

`paymentTypeCode || 'account_activation'` meant a member depositing savings had
the payment post to ACTIVATION FEE INCOME instead of their savings account.
Now defaults to `deposit`.

**3. Nothing was validated before sending.** Amount, currency, type and phone
now go through NaJiki's own rules first, so a bad request fails with a Kunity
message instead of a 400 from their Zod schema. Phone normalisation mirrors
`checkPayoutPhone` (`0772…` / `+256…` / `00256…` / `772…` → `2567XXXXXXXX`,
non-Ugandan refused).

---

## Payloads, payout side

There was no payout client at all — `lib/payments` only ever called
`POST /api/payments`.

`lib/payments/najiki-payout.ts` implements `CreatePayoutRequestSchema` exactly:

| field | rule |
| --- | --- |
| `tenantCode` | required — it decides whose wallet is debited |
| `idempotencyKey` | ≥ 8 chars |
| `amount` | > 0, ≤ `MAX_MAJOR_AMOUNT` (999,999,999,999.99) |
| `currency` | `/^[A-Za-z]{3}$/`, upper-cased |
| `reasonCode` | ≤ 64 |
| `description` | ≤ 200 |
| optional fields | **omitted**, not `null` — `z.string().optional()` rejects null |

`lib/payments/payout-dispatcher.ts` is the state machine:

```
pending --claim--> sending --confirmed--> sent
                          --rejected----> failed  (+ reversal entry)
                          --ambiguous---> pending (reconcile, never resend)
```

The ambiguous case is the one that matters. A transport failure after a
mobile-money send means the money **may already have left**. Marking that
`failed` would trigger a reversal and pay the member twice, so ambiguity is left
visible in the queue instead. There are 34 dispatcher assertions, including one
that ambiguous never maps to `failed`.

`kunity.reverse_failed_payout` did not exist and is now live: it posts a
reversing journal entry, returns the money to the member's wallet **and** the
SACCO float, is idempotent on the payout id, and refuses to reverse a payout
already marked `sent`.

---

## What else the live database was missing

`SYS-LOANS` and `SYS-INTEREST` did **not exist for either SACCO**. Both are
required by the loan paths, so the first repayment would have raised. Both are
now provisioned for `k-unity-sac` and `lun-sac`.

Also added: `kunity.payment_requests.loan_id`, so a repayment names its loan
instead of guessing when a member has several.

---

## Verification

| suite | result |
| --- | --- |
| `test/live-pack-verify.mjs` (file 09 now part of the pack) | **212/212** |
| `test/najiki-payload-contract-tests.mjs` (new) | **65/65** |
| `test/payout-dispatcher-tests.mjs` (new) | **34/34** |
| `test/money-engine-round10-tests.mjs` | 91/91 |
| `test/money-engine-pentest-tests.mjs` | 27/27 |
| `test/money-engine-attack-tests.mjs` | 68/68 |
| `test/withdrawal-settings-tests.mjs` | 47/47 |
| `test/migrations-reapply-tests.mjs` | 8/8 |

Every SQL path was also exercised against the **live** database and rolled back,
with the state confirmed unchanged afterwards:

- payout reversal: member 12,000 → 11,500 (debited) → **12,000** (restored),
  float 9,000 → **9,000**, payout `failed` with a reversal entry, second call
  `already_reversed`, and a `sent` payout correctly refused;
- loan repayment 400 against a 500/50 instalment: interest 50 then principal
  350, wallet unchanged, balance not credited to savings, journal 400/400;
- overpayment 900 against 500: principal 500 paid, **400 credited to savings**,
  journal 900/900.

`npx tsc --noEmit` is clean. `npm run build` cannot complete in this sandbox —
it fails fetching Google Fonts (`fonts.googleapis.com` is not reachable here),
which is environmental and unrelated to these changes.

---

## Operational notes, stated plainly

1. **The payout cron must be scheduled.** `/api/cron/payouts` exists but nothing
   calls it. Until a scheduler hits it with `CRON_SECRET`, pending withdrawals
   stay pending. That is the safe failure — the row is visible — rather than a
   silent double payment, but it is still a manual step.

2. **`tenantCode` is per SACCO by necessity.** A single `NAJIKI_TENANT_CODE`
   env var would be wrong the moment a second SACCO exists, so there
   deliberately isn't one. The mapping is `kunity.org_settings['najiki.tenant_code']`
   and is now populated for both SACCOs.

3. **`NAJIKI_WEBHOOK_SECRET` must be the dedicated per-application secret.**
   The API-key fallback only works for legacy application rows that have no
   webhook secret configured.

4. **Ambiguous payouts need a human.** They stay `pending` with
   `failure_reason = 'unconfirmed:awaiting_reconciliation'`. Nothing in Kunity
   polls NaJiki for the final state yet — that reconciliation job is the
   remaining piece if unconfirmed payouts ever appear.
