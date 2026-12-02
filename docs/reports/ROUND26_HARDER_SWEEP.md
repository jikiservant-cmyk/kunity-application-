# Round 26 — harder sweep of the SMS money path

Scope: "run the tests harder, read the code word by word, contrast with the database,
confirm nothing breaks, fix flaws without breaking anything."

## 1. Test-harness reality check (must read first)

`node test/*.mjs` is **not** the way this repo runs. 15 of the 62 suites failed on a
clean checkout for environmental reasons only:

| Cause | Suites |
|---|---|
| `node_modules/next` in this sandbox has **no `exports` map**, so `import 'next/server'` cannot resolve (the file exists as `next/server.js`) | 10 |
| suites import `lib/*.ts` **without an extension**; plain Node cannot resolve or type-strip them | 3 |
| suites need a live server (`BASE_URL`), 3 listening ports, or NaJiki keys — only `.env.example` exists | 3 |

Running them under `npx tsx@4` (the runner the suites' own header comments specify)
loads them properly. Adding `/tmp/next-resolve.mjs` as a Node loader covers the rest.
**Neither the repo nor `package.json` was changed for this.**

Result with `tsx`: **59 / 62 pass**. The 3 that do not are documented in §6.

## 2. Flaw found and FIXED — charge without dispatch (`lib/sms.ts`)

`sendSms()` debited `public.wallets` **first** and only afterwards resolved the NaJiki
configuration and tenant code:

```
debit_sms_wallet            <- money committed here
resolveNajikiTenantCode()   <- could fail
if (!url || !key || !tenantCode) return { success: false, 'SMS Gateway configuration missing' }
```

Nothing refunded on that path. So any send that reached the debit and then failed
resolution left the tenant **charged with no message and no refund**.

The trigger is not hypothetical: `resolveNajikiTenantCode` fails for *any* SACCO with no
`kunity.org_settings` `najiki.tenant_code`, no `public.tenants` row and no
`kunity.organizations.code`. That is an ordinary operational state, not a crash.

**Fix:** the configuration and tenant-code resolution were hoisted **above** the debit.
Nothing is charged unless a dispatch is actually possible. The debit, the 4xx refund, the
5xx no-refund policy and the deduplication keys are untouched.

**Proof:** `test/sms-recording-e2e-tests.mjs` gained
`unresolvable NaJiki tenant: refused BEFORE any debit (no silent charge)`, asserting
`debits.length === 0` and an untouched balance. Verified to **fail against the old
`sms.ts` and pass against the new one** — it guards the real regression, not a shape.

## 3. Flaw found and FIXED — raw phone number in logs (`lib/sms.ts`)

The success line logged `recipientPhone` in full while the adjacent line deliberately
logged `maskedPhone`. Now both log the masked form (`+256***56`).

## 4. Tests corrected, not weakened (§ evidence for each)

| File | Was | Now | Why correct |
|---|---|---|---|
| `sms-recording-e2e-tests.mjs` | stub never answered `kunity.org_settings` / `kunity.organizations` / `tenants?select=code,is_active`, so the real resolver never ran | stub answers them; added tenant-code switch | the suite was passing *without* exercising tenant resolution |
| `sms-notifications-tests.mjs` | asserted a local variable name `authenticatedUserId` | asserts the property: key is `welcome-<session user>` and `memberId: authenticatedUserId` | behaviour unchanged; the assertion was coupled to a variable |
| `sms-purchase-pentest-tests.mjs` (1 case) | expected `+256772123456` | expects `256772123456` | NaJiki strips `+` (`checkPayoutPhone`) |
| `sms-topup-e2e-tests.mjs` | `+256…` | `256…` | same |
| `sms-purchase-najiki-live-contract-tests.mjs` | `+256…` | `256…` | same |
| `najiki-endpoint-config-tests.mjs` | called `createPaymentIntent` without `tenantCode`/`reference` | supplies both | the provider requires them; the old call died before reaching the tested network path |

**Phone-format evidence (why the code was right, not the tests):** NaJiki's own
`checkPayoutPhone` (`src/lib/payout-security.ts`) does
`if (digits.startsWith('+')) digits = digits.slice(1)` and returns bare digits; its Zod
schema is `z.string().min(9).max(15)` with no `+` requirement. Kunity's payout normaliser
already returns bare digits and `najiki-payload-contract-tests` asserts exactly that. The
expectation, not the code, was stale.

## 5. Things suspected and DISPROVED

* **`refund_sms_wallet` lets you refund less than you debited.** No: the database raises
  `Refund amount does not match the…` on a partial refund. Verified live.
* **`refund_sms_wallet` is not idempotent.** No: replaying an identical refund returned
  the original row and left the balance unchanged.
* **`debit_sms_wallet` idempotency.** Confirmed live: debit 50 twice with the same key
  debits once.

## 6. Still failing — neither caused by this round nor fixable from here

| Suite | Result | Cause |
|---|---|---|
| `attack-tests` | needs servers on :3000/:3001/:3002 plus a mock | architectural, wants a pre-fix worktree served |
| `live-surface-pentest-tests` | `fetch failed` | needs a deployed Base URL |
| `najiki-webhook-e2e-tests` | 9/30 | **proven pre-existing**: identical 9/30 with and without this round's changes (`git stash`) |

## 7. Left deliberately unchanged

`public.debit_sms_wallet` and `public.process_topup_webhook` still carry
`search_path = ""` (empty) while their siblings use `pg_catalog, public, pg_temp`.
Not exploitable today: all ten `public` wallet functions are `service_role`-only, `anon`
and `authenticated` hold no `CREATE` on `public`, and every table reference in their
bodies is `public.`-qualified (read directly, not grepped). Changing it is a live SMS
billing change and was **not authorised**, so it was not made.

Also unchanged from earlier rounds: no cron scheduler, `needs_review` pages nobody,
`payment_configs` secrets are referenced not encrypted.

## 8. Verification

* `tsc --noEmit` clean.
* 59/62 suites pass under `tsx`; 288/288 `live-pack-verify`, 36/36 `payment-rpc`,
  42/42 `financial`, 27/27 `build-from-zero`, 60/60 `payout-dispatcher`, 47/47
  `withdrawal-settings`, 27/27 `money-engine-pentest`.
* Live DB restored: SMS wallet `0`, no `r26*` rows, `kunity` functions with `public` in
  `search_path` = `0`.
