/**
 * Two-browser invitation session regression checks.
 *
 * These use the REAL Supabase JS client and the REAL fresh-sign-in helper against
 * a local, stateful GoTrue double. They do not contact or mutate a Supabase
 * project. The double models the important distinction between deleting Auth
 * sessions and merely checking a JWT's signature/expiry.
 *
 * Run: node test/staff-invitation-session-tests.mjs
 */
import http from 'node:http';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { createClient } from '@supabase/supabase-js';

register(new URL('./lib/ts-resolve-hooks.mjs', import.meta.url));
const {
  establishFreshInvitationSession,
  INVITATION_SESSION_WARNING,
  INVITATION_SIGN_IN_WARNING,
} = await import('../lib/invitation-session.ts');

const EMAIL = 'invited-officer@example.test';
const PASSWORD = 'a-secure-password-123';
const USER = {
  id: 'a3333333-3333-4333-8333-333333333333',
  aud: 'authenticated',
  role: 'authenticated',
  email: EMAIL,
  email_confirmed_at: '2026-01-01T00:00:00.000Z',
  app_metadata: {},
  user_metadata: {},
  identities: [],
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

let password = null;
let nextSession = 0;
let sessions = new Map();
let accessTokens = new Map();
let refreshTokens = new Map();
let failGlobalLogout = false;
let failOthersLogout = false;
let logoutScopes = [];

function deleteSession(id) {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  accessTokens.delete(session.accessToken);
  refreshTokens.delete(session.refreshToken);
}

function issueSession() {
  const id = `session-${++nextSession}`;
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const accessToken = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    sub: USER.id,
    session_id: id,
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.local-signature`;
  const session = {
    id,
    accessToken,
    refreshToken: `refresh-${id}`,
  };
  sessions.set(id, session);
  accessTokens.set(session.accessToken, id);
  refreshTokens.set(session.refreshToken, id);
  return session;
}

function sessionForAccess(token) {
  const id = accessTokens.get(token);
  return id ? sessions.get(id) : null;
}

function sessionResponse(session) {
  return {
    access_token: session.accessToken,
    refresh_token: session.refreshToken,
    token_type: 'bearer',
    expires_in: 3600,
    user: USER,
  };
}

function resetAuth() {
  password = null;
  nextSession = 0;
  sessions = new Map();
  accessTokens = new Map();
  refreshTokens = new Map();
  failGlobalLogout = false;
  failOthersLogout = false;
  logoutScopes = [];
}

const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  const url = new URL(req.url || '', 'http://local.test');
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const session = sessionForAccess(token);
  res.setHeader('content-type', 'application/json');

  const rejectSession = () => {
    res.statusCode = 403;
    res.end(JSON.stringify({
      code: 403,
      error_code: 'session_not_found',
      msg: 'Session from session_id claim in JWT does not exist',
    }));
  };

  if (url.pathname === '/auth/v1/user' && req.method === 'GET') {
    if (!session) return rejectSession();
    return res.end(JSON.stringify(USER));
  }

  if (url.pathname === '/auth/v1/user' && req.method === 'PUT') {
    if (!session) return rejectSession();
    if (typeof body.password === 'string' && body.password) {
      password = body.password;
      // Match GoTrue UserUpdatePassword: preserve the session used for the
      // update, but revoke every other session for this user.
      for (const [id, candidate] of [...sessions]) {
        if (id !== session.id) deleteSession(id);
      }
    }
    return res.end(JSON.stringify(USER));
  }

  if (url.pathname === '/auth/v1/logout' && req.method === 'POST') {
    if (!session) return rejectSession();
    const scope = url.searchParams.get('scope') || 'global';
    logoutScopes.push(scope);
    if (scope === 'global' && failGlobalLogout) {
      res.statusCode = 403;
      return res.end(JSON.stringify({ code: 403, error_code: 'session_not_found', msg: 'session not found' }));
    }
    if (scope === 'others' && failOthersLogout) {
      res.statusCode = 403;
      return res.end(JSON.stringify({ code: 403, error_code: 'session_not_found', msg: 'session not found' }));
    }
    if (scope === 'global') {
      for (const id of [...sessions.keys()]) deleteSession(id);
    } else if (scope === 'others') {
      for (const [id] of [...sessions]) {
        if (id !== session.id) deleteSession(id);
      }
    } else if (scope === 'local') {
      deleteSession(session.id);
    }
    res.statusCode = 204;
    return res.end();
  }

  if (url.pathname === '/auth/v1/token' && req.method === 'POST') {
    if (url.searchParams.get('grant_type') === 'password') {
      if (!password || body.email !== EMAIL || body.password !== password) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid login credentials' }));
      }
      return res.end(JSON.stringify(sessionResponse(issueSession())));
    }
    if (url.searchParams.get('grant_type') === 'refresh_token') {
      const id = refreshTokens.get(body.refresh_token);
      const refreshed = id ? sessions.get(id) : null;
      if (!refreshed) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid refresh token' }));
      }
      return res.end(JSON.stringify(sessionResponse(refreshed)));
    }
  }

  res.statusCode = 404;
  res.end(JSON.stringify({ message: 'not found', path: url.pathname }));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('no test port');
const url = `http://127.0.0.1:${address.port}`;

function client() {
  return createClient(url, 'local-anon-key', {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  });
}

async function openTwoBrowsers() {
  resetAuth();
  const invitation = issueSession();
  const invitedBrowser = client();
  const copiedLinkBrowser = client();
  const completionClient = client();
  const tokens = {
    access_token: invitation.accessToken,
    refresh_token: invitation.refreshToken,
  };
  await invitedBrowser.auth.setSession(tokens);
  await copiedLinkBrowser.auth.setSession(tokens);
  await completionClient.auth.setSession(tokens);
  return { invitation, invitedBrowser, copiedLinkBrowser, completionClient };
}

async function oldTokenIsRejected(browser, invitation) {
  const { error } = await browser.auth.getUser(invitation.accessToken);
  assert.ok(error, 'the copied invitation access token was still accepted');
  const refreshed = await browser.auth.refreshSession({ refresh_token: invitation.refreshToken });
  assert.ok(refreshed.error, 'the copied invitation refresh token was still accepted');
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
    console.log(`  ✅ PASS  ${name}`);
  } catch (error) {
    results.push({ name, pass: false, detail: error?.message || String(error) });
    console.error(`  ❌ FAIL  ${name}: ${error?.message || error}`);
  }
}

try {
  await check('global logout invalidates both copies of a shared invitation session', async () => {
    const { invitation, invitedBrowser, copiedLinkBrowser, completionClient } = await openTwoBrowsers();
    const updated = await completionClient.auth.updateUser({ password: PASSWORD });
    assert.equal(updated.error, null);
    const loggedOut = await completionClient.auth.admin.signOut(invitation.accessToken, 'global');
    assert.equal(loggedOut.error, null);

    const fresh = await establishFreshInvitationSession(
      invitedBrowser.auth,
      EMAIL,
      PASSWORD,
      { previousSessionsRevoked: true }
    );
    assert.deepEqual(fresh, { signedIn: true, previousSessionsRevoked: true, error: null });
    await oldTokenIsRejected(copiedLinkBrowser, invitation);
    const current = await invitedBrowser.auth.getUser();
    assert.equal(current.error, null);
    assert.equal(current.data.user.email, EMAIL);
    assert.deepEqual(logoutScopes, ['global']);
  });

  await check('others logout is a fallback when global logout fails', async () => {
    const { invitation, invitedBrowser, copiedLinkBrowser, completionClient } = await openTwoBrowsers();
    const updated = await completionClient.auth.updateUser({ password: PASSWORD });
    assert.equal(updated.error, null);
    failGlobalLogout = true;
    const loggedOut = await completionClient.auth.admin.signOut(invitation.accessToken, 'global');
    assert.ok(loggedOut.error, 'the test double should fail global logout');
    failGlobalLogout = false;

    const fresh = await establishFreshInvitationSession(
      invitedBrowser.auth,
      EMAIL,
      PASSWORD,
      { previousSessionsRevoked: false }
    );
    assert.deepEqual(fresh, { signedIn: true, previousSessionsRevoked: true, error: null });
    await oldTokenIsRejected(copiedLinkBrowser, invitation);
    const current = await invitedBrowser.auth.getUser();
    assert.equal(current.error, null);
    assert.deepEqual(logoutScopes, ['global', 'others']);
  });

  await check('failed fallback cleanup returns an honest warning and does not claim revocation', async () => {
    const { invitation, invitedBrowser, copiedLinkBrowser, completionClient } = await openTwoBrowsers();
    const updated = await completionClient.auth.updateUser({ password: PASSWORD });
    assert.equal(updated.error, null);
    failGlobalLogout = true;
    const loggedOut = await completionClient.auth.admin.signOut(invitation.accessToken, 'global');
    assert.ok(loggedOut.error);
    failGlobalLogout = false;
    failOthersLogout = true;

    const fresh = await establishFreshInvitationSession(
      invitedBrowser.auth,
      EMAIL,
      PASSWORD,
      { previousSessionsRevoked: false }
    );
    assert.equal(fresh.signedIn, true);
    assert.equal(fresh.previousSessionsRevoked, false);
    assert.equal(fresh.error, INVITATION_SESSION_WARNING);
    assert.deepEqual(logoutScopes, ['global', 'others', 'local']);
    // The double deliberately leaves the copied session alive here. The helper
    // must not report success merely because it attempted a logout.
    const copied = await copiedLinkBrowser.auth.getUser(invitation.accessToken);
    assert.equal(copied.error, null);
  });

  await check('failed fresh sign-in clears the local invitation session and reports failure', async () => {
    const { invitation, invitedBrowser, copiedLinkBrowser, completionClient } = await openTwoBrowsers();
    const updated = await completionClient.auth.updateUser({ password: PASSWORD });
    assert.equal(updated.error, null);
    const loggedOut = await completionClient.auth.admin.signOut(invitation.accessToken, 'global');
    assert.equal(loggedOut.error, null);

    const fresh = await establishFreshInvitationSession(
      invitedBrowser.auth,
      EMAIL,
      'not-the-password',
      { previousSessionsRevoked: true }
    );
    assert.equal(fresh.signedIn, false);
    assert.equal(fresh.previousSessionsRevoked, false);
    assert.equal(fresh.error, INVITATION_SIGN_IN_WARNING);
    const local = await invitedBrowser.auth.getSession();
    assert.equal(local.data.session, null);
    await oldTokenIsRejected(copiedLinkBrowser, invitation);
  });
} finally {
  await new Promise((resolve) => server.close(resolve));
}

const failed = results.filter((result) => !result.pass);
console.log(`\n${results.length - failed.length}/${results.length} invitation session checks passed`);
if (failed.length) process.exitCode = 1;
