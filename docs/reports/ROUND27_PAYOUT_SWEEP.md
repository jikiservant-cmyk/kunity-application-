# Round 27 — same treatment for the payout routes

Method identical to round 26 (the SMS work): read every payout-related file line by
line, contrast each assumption against the live database, run the suites hard, fix only
what can be proven, then prove the fix fails without it.

Files read in full: `app/api/admin/withdrawals/route.ts`,
`app/api/cron/payouts/route.ts`, `lib/payments/payout-dispatcher.ts`,
`lib/payments/najiki-payout.ts`, `lib/audit-logger.ts`, plus migration
`46_withdrawal_atomic.sql` and `live-2026-11-30/06_withdrawal_settings.sql`.

## 1. Flaw found and FIXED — audit rows silently dropped (`ip_address`)

`kunity.audit_events.ip_address` is PostgreSQL **`inet`**, not text. Verified live:

```
pg_input_is_valid('203.0.113.9',          'inet') = true
pg_input_is_valid('203.0.113.9:5555',     'inet') = false
pg_input_is_valid('[2001:db8::1]:443',    'inet') = false
pg_input_is_valid('proxy.internal',       'inet') = false
pg_input_is_valid('unknown',              'inet') = false
```

`lib/audit-logger.ts` — the single funnel every admin audit write goes through — passed
`params.ipAddress` straight into that column, and its insert error is only logged
(the function "never throws" by design). So a proxy header of `[2001:db8::1]:443` or
`unknown, 10.0.0.1` made PostgreSQL answer **22P02** and the audit row for the admin
action was **silently discarded**.

`app/api/admin/withdrawals/route.ts` had the same exposure on both of its own inserts
(`set_enabled` and `save`) — i.e. the two controls that decide whether a SACCO's
members can withdraw money at all, and how much.

This matters more than a logging nit: `mem` zero, `withdraw.enabled` is a *money control*.
"Withdrawals were disabled at 14:02" has to be provable afterwards.

**Fix:** `toInetOrNull()` / `toUuidOrNull()` in `lib/audit-logger.ts`, applied at the
funnel so every caller is covered, and reused by the withdrawals route.

## 2. Same bug, second column — `entity_id`

`audit_events.entity_id` is **`uuid`**. A global admin may name any organization id, and
nothing validated it; a non-uuid value dropped the row exactly the same way. Now
normalised to NULL ("not an id") instead of junk.

Note this mirrors a guard `audit-logger.ts` already had for `actor_id` (a missing
`kunity.profiles` row) — the same failure mode was left open on two other columns.

## 3. Verified, not assumed — the DB really enforces the withdrawal switch

Before trusting `06_withdrawal_settings.sql` as the enforcement seam I checked the
*deployed* function, not the file:

```
kunity.member_withdraw_atomic
  checks_enabled_switch = true      (withdraw.enabled, default FALSE)
  checks_txn_limit     = true
```

So the dispatcher does not need to re-check limits, and the settings route is the right
place to make the audit trail durable.

## 4. Verified correct — the one place that could pay a member twice

`settlePayout` and the reconciliation loop both pass `p_confirm_not_sent: true` to
`reverse_failed_payout`. That flag is what allows a reversal on a row currently in
`sending` (without it the reversal raises and the member's money is stranded). It is only
honest if `mapPayoutStatus` can return `'failed'` **solely** for a hard verdict:

```ts
if (result.ambiguous) return { status: 'pending', needsReconciliation: true };
if (result.ok)        return { status: 'sent',    needsReconciliation: false };
if (result.status === 'failed') return { status: 'failed', needsReconciliation: false };
```

Confirmed: ambiguous is checked **first**, so a transport failure, timeout or unknown
status parks the row and never reverses. The invariant holds — the comments claiming it
were just too thin to protect it, so both call sites now state the exact condition that
makes the flag safe. **No behaviour change.**

Also confirmed correct: `najiki-payout.ts` resolves the two opposite meanings of
`PAYOUT_IDEMPOTENCY_SPENT` (earlier attempt failed and was reversed) and
`PAYOUT_IDEMPOTENCY_AMBIGUOUS` (may already have paid — never resend). Treating both as
"rejected" would reverse money that had already left.

## 5. Left unchanged, and why

* `app/api/cron/payouts/route.ts` — the flow, guard order and `CRON_SECRET`
  constant-time check are sound. Still no scheduler (infrastructure, not code).
* No global-admin organization-existence check in the withdrawals route. It is real but
  low severity: a bogus org id writes orphaned settings rows that no SACCO reads, and
  `member_withdraw_atomic` re-reads settings by the member's own organization. Not
  changed rather than piled onto this round.

## 6. Verification

* `tsc --noEmit` clean.
* `audit-ip-guard-tests.mjs` (**new**, 11 checks) covers IPv4, IPv4:port, bracketed IPv6,
  bare IPv6, hostnames, `unknown`, empty/null, and asserts no returned value can be
  rejected by an `inet` cast. **Confirmed to fail against the unpatched
  `audit-logger.ts`.**
* Live DB round-trip: `2001:db8::1` inserts and reads back as `host = 2001:db8::1`;
  probe row deleted.
* `payout-dispatcher 60/60`, `payout-pentest 17/17`, `withdrawal-settings 47/47`,
  `najiki-payload-contract 65/65`, `najiki-contract 18/18`,
  `live-pack-verify 288/288`, `payment-rpc 36/36`, `financial 42/42`,
  `build-from-zero 27/27`.
* Full sweep under `tsx`: **60 / 63**. The 3 failures are the same ones documented in
  round 26 §6 (`attack-tests` needs 3 live servers, `live-surface-pentest-tests` needs a
  deployed URL, `najiki-webhook-e2e-tests` proven pre-existing 9/30 via `git stash`).
* Live payout queue left clean: `payout_queue_health()` all zero, `oldest_pending_at: null`.
