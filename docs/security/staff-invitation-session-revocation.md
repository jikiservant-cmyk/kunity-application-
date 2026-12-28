# Staff invitation session hardening

Local-only change; no production Auth users, sessions, or data were modified.

## Completion flow

1. The invited user redeems the app-owned one-time link and opens the invitation page.
2. `POST /api/admin/account/complete-invite` verifies the invited profile and updates the password as that user, not as service role.
3. The API performs a **global** Auth logout after the password update. Current GoTrue password updates preserve the session used for the update; a copied implicit link can give two browsers the same session, so an `others`-only logout is not sufficient.
4. The page creates a fresh password-backed session. If the API could not confirm global logout, it also revokes every session other than that fresh session.
5. The one-time `password_initialized_at` marker is still required. A failed marker write is reported separately from a failed password update or logout.

The revocation calls use Supabase's lower-level `auth.admin.signOut(token, scope)` method so HTTP errors are not suppressed as “already signed out.” A failed cleanup produces a warning; it is not reported as successful revocation.

## Residual access-token limitation

Deleting Auth sessions and refresh tokens does **not** instantly invalidate every already-issued access token. An API that only verifies a JWT signature and `exp` can continue accepting that token until it expires. GoTrue's `getUser()` path checks the referenced session and can reject it with `session_not_found`; this is different from signature-only verification. The app's authorization routes use server-side Auth verification, but this note does not claim immediate invalidation at every possible direct PostgREST or third-party API.

## Security boundary

A stolen valid invitation link can authenticate the invited identity and ultimately expose that identity's staff permissions. The focused review did **not** prove that an attacker can arbitrarily alter database rows. Column-level grants, function ACLs, service-role routes, and custom-auth routes remain separate review work; this change does not claim to close those possibilities.

## Regression coverage

- `node test/pentest-staff-invites-tests.mjs` checks the real completion route against a hostile local HTTP/Supabase double, including global logout and failure reporting.
- `node test/staff-invitation-session-tests.mjs` uses the real Supabase JS client and fresh-sign-in helper against a local stateful Auth double. It covers two browsers holding the same copied invitation session, fallback `others` revocation, and an unconfirmed cleanup.
- These are local regression tests, not a production replay or a real-browser E2E test.

Implementation references: [Supabase sign-out documentation](https://supabase.com/docs/guides/auth/signout), [Supabase sessions documentation](https://supabase.com/docs/guides/auth/sessions), and the official GoTrue `internal/models/user.go` / `internal/api/logout.go` source.
