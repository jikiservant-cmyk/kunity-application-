# Round 28 — "fix all of them", code by code

Committed `7ca8c0d`. Every claim below was measured against the live database or a real
Postgres, not inferred from a file.

## Correction first: I was wrong about a "failing" suite

In rounds 26 and 27 I reported `najiki-webhook-e2e-tests` as a pre-existing **9/30**
failure. It is not. It passes **30/30** under the runner its own header specifies:

```
node --import ./test/lib/ts-resolve.mjs test/najiki-webhook-e2e-tests.mjs
```

`tsx` conflicts with the `register()` hook that swaps in the fake Supabase client, so the
route constructed a real client and every RPC went out to a closed port. My "stash and
re-run" control compared two runs that were **both** wrong, which is how a broken method
survived two rounds.

Running every suite with its documented runner gives a true baseline: **61 / 63**, not
59/63. The 2 remaining need live servers on :3000/:3001/:3002 and a real `BASE_URL`.

## Issue 1 — an anonymous write primitive (CRITICAL, fixed, applied live)

`public.rp_create_school_from_admin_profile(p_admin_profile_id uuid)`:

| property | value |
|---|---|
| `prosecdef` | **true** (owner `postgres`) |
| `has_function_privilege('anon', …, 'EXECUTE')` | **TRUE** |
| `has_function_privilege('authenticated', …, 'EXECUTE')` | **TRUE** |
| returns | `void` → callable over PostgREST RPC |
| `auth.uid()` in body | **false** |
| role/`current_setting` check in body | **false** |

Its body writes `public.admin_profiles`, `public.tenants`, `school.schools`,
`school.people`, and `school.staff_users` with `staff_role = 'school_admin'`, taking the
profile id straight from the caller. An unauthenticated holder of the anon key could mint
a school-admin identity.

Live tables were **not** empty: `admin_profiles 77`, `school.schools 24`,
`school.staff_users 39`.

**Why revoking cannot break registration — three independent checks:**
1. not a trigger function (`prorettype` is `void`, not `trigger`);
2. nothing calls it — `pg_proc` scan for callers returns **0** (excluding itself);
3. the live trigger `trg_admin_profiles_school` points at
   `handle_admin_profile_school_registration`, whose body does its own
   `insert into school.schools` and does **not** reference this function.

**Applied live and verified:**
```
anon_can = false   auth_can = false   svc_can = true
acl = postgres=X/postgres | service_role=X/postgres
```
Row counts unchanged (77 / 24 / 39); trigger still enabled. The one anon-callable
`public`-schema SECURITY DEFINER function is gone (30 remain, all in `sacco` / `school` /
`church` / `business`, with their own auth helpers).

New `16_lock_school_registration_rpc.sql` + `rollback-16.sql`. The migration is **guarded
by a `DO` block** — the function is not created by this pack, and a bare `REVOKE` naming a
missing function aborts the whole file. Offline pack: deliberate no-op. Live: acts.

## Issue 2 — rollback that silently did nothing (fixed, proven)

`rollback-09.sql` dropped `kunity.reverse_failed_payout` with a **four**-argument
signature. Live has **five** (`p_confirm_not_sent boolean`). `DROP FUNCTION IF EXISTS`
matches the exact argument list, so the rollback reported success and left the function in
place. Proven in a real Postgres:

```
after wrong-arity DROP IF EXISTS, function count = 1   (no-op confirmed)
after correct-arity DROP,        function count = 0
```

Now names both arities so either revision rolls back.

## Issue 3 — writes to a non-existent organization (fixed)

The withdrawals route took any `organizationId` from a global admin and wrote settings
rows and an audit record for it. Now validates the uuid shape (400) and the row (404)
**after** `assertTenantMatch`, so it adds no access, only stops writes to a tenant that is
not real.

## Verified as already correct (no change)

* `member_withdraw_atomic` live **does** enforce `withdraw.enabled` (default false), the
  per-transaction cap and the daily cap. Checked in the deployed function, not the file.
* `mapPayoutStatus` checks `ambiguous` **first**, so `p_confirm_not_sent: true` can never
  reverse a payout that may have left. Documented at both call sites in round 27.
* rollback-10 correctly does **not** drop `reverse_failed_payout`; its header says so and
  the file agrees.

## Found, deliberately NOT changed — another application's surface

A whole-database scan found **30** other anon-executable SECURITY DEFINER functions. This
repo's migrations contain **zero** references to the `sacco` schema and never define
`rp_create_school_from_admin_profile`, so these belong to the shared school/SACCO apps.

Highest-concern examples, reported not touched:

| function | why it matters |
|---|---|
| `sacco.decrypt_secret(text)` | anon-callable decryption oracle |
| `sacco.create_journal_entry(...)` | anon can post ledger entries |
| `sacco.process_transaction(...)` | anon can move money between accounts |
| `church.create_usher_session(...)` | anon can mint an usher session |
| `business.create_api_key(...)` | anon can mint an API key for an MFI id |
| `school.fn_issue_manual_link_token(uuid)` | anon can mint a staff link token |

Live exposure today is limited by empty data (`sacco.journal_entries 0`,
`business.api_keys 0`, `church.usher_sessions 0`), which is luck, not design. I did not
apply a blanket `REVOKE ... FROM anon` because those apps may have client-side RPC calls I
cannot see from this repository, and silently breaking another team's registration is
exactly the kind of "fix" this round is supposed to avoid.

## Verification

* `tsc --noEmit` clean.
* `live-pack-verify` **291/291** (new section 27 asserts the privilege is closed, and is
  conditional so the offline pack stays meaningful).
* Full sweep with documented runners: **61 / 63**. Remaining 2 need live servers.
* Live DB: settings/audit untouched, `kunity` payout queue still all-zero.
