# Kunity verification and penetration test — 2026-12-10

## Scope

Local verification of branch `arena/64bc3942-kunity-application` using the real Next.js route/component code, PGlite/PostgreSQL, HTTP mocks, and Auth/Supabase doubles. No hosted production environment, real NaJiki account, or real-browser executable was used.

## Final results

| Check | Result |
| --- | --- |
| Broad local suite, with only the two external-server probes excluded: `SKIP_LIVE_SERVER=1 npm run test:quiet` | **125 passed, 0 failed, 2 skipped (127 files)** |
| Fixed-code live attack replay: `ATTACK_SKIP_POSITIVE_CONTROLS=1 node test/attack-tests.mjs` | **36/36 passed**; original-vulnerable-server positive controls were **not run** |
| Live surface probe against the local Next server and mock: `BASE_URL=http://localhost:3000 node test/live-surface-pentest-tests.mjs` | **14/14 passed** |
| Money lifecycle against PGlite and the real dispatcher | **48/48 passed** |
| TypeScript: `npx tsc --noEmit` | **passed** |
| Lint: `npm run lint` | **passed with 5 existing warnings, 0 errors** |
| `git diff --check` | **passed** |

The two files skipped by the broad command are `attack-tests.mjs` and `live-surface-pentest-tests.mjs`; both were run separately as shown above. This is not a claim that one all-in-one production/full-stack run was green.

Earlier focused runs, also included in the broad suite, passed:

- Staff invitation pentest: **49/49**.
- Invitation session handling: **4/4**.
- Invite callback: **14/14**.
- Staff account security: **81/81**.
- Signup E2E: **31/31**.
- Loan-form E2E: **51/51**.
- NaJiki webhook E2E: **39/39**, using a local signer because the external NaJiki source tree was unavailable; module-resolution errors were removed by the shared test loader.
- From-zero migrations: **27/27**; live-pack verification: **297/297**; migration reapply: **8/8**; migration 30/31 checks: **3/3**.

## Repairs made during verification

- Replaced CommonJS `require()` calls in `app/api/payments/[intentId]/route.ts` with static Supabase imports, fixing the route under ESM/test execution.
- Changed type-only imports in the payment gateway and SMS template route to `import type`.
- Extended the test-only loader to resolve aliases/extensionless TypeScript and transpile TS/TSX, and wired it into the serial runner for suites that need it.
- Corrected stale test fixtures: browser-equivalent CSRF headers, current payment payloads, provider currency fields, SQL error codes, and the required `public.tenants` fixture chain.
- Excluded three production-state-only migration patches from generic loan/lifecycle fixtures, with the reason documented in those tests. Their dedicated migration/security coverage remains separate.
- Updated probes to assert fail-closed 400/404/403 behavior rather than stale redirect or raw-internal-error expectations.

## Penetration-test conclusion and remaining limits

The final local fixed-code replay blocked the tested cross-tenant admin, member identity spoofing, malformed money input, foreign loan/account access, unsigned webhook, CORS, and rate-limit attacks. Legitimate top-up, replay/idempotency, withdrawal, repayment, and payment-recovery controls also passed. **No new exploitable vulnerability was confirmed by this local run.**

This is not a production security certification:

- No real-browser/two-browser session replay was run.
- No hosted production or real provider validation was performed; the local servers were stopped after testing.
- The original vulnerable server was not available, so the attack replay does not prove before/after reproduction.
- HTTP/Auth/PGlite doubles do not prove every PostgREST, RLS, column-grant, function-ACL, service-role, or custom-auth behavior.
- The external NaJiki signer source was unavailable, so signature E2E cases used the suite's explicitly reported local signer.
- Earlier read-only Supabase inspection found no focused authenticated table-write grants, but column-level privileges, complete function ACLs, and real two-browser replay remain outstanding.
- Global logout/password changes do not immediately invalidate every already-issued JWT for every API; signature-only/direct PostgREST access can remain possible until token expiry.
