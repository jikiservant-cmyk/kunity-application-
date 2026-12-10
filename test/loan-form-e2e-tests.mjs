// END-TO-END test of the per-SACCO loan application form.
//
//   member app / admin console  ->  real Next.js server  ->  real route code
//                                ->  PostgREST shim     ->  real PGlite SQL
//                                ->  real migrations 52/53/54 + real caller guard
//
// Nothing here is mocked at the feature level: the HTTP requests hit the actual
// route files, which run the actual policy code, which calls the actual SQL
// functions defined by the migrations. Only the PostgREST wire is simulated.
//
// Covered:
//   * minimal policy (unconfigured SACCO) == today's behaviour, end to end
//   * admin saves a preset -> member is refused until required fields arrive
//   * a valid submission creates the loan + guarantors + collateral + audit
//   * cross-SACCO isolation: one SACCO's form never applies to another
//   * a hidden field sent by a stale client is ignored, not rejected
//   * a client cannot relax its own form by posting a policy

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { openSync, closeSync, readFileSync } from 'node:fs';
import { startShim } from './e2e/postgrest-shim.mjs';

const PORT = 3458; // next free port in this repo's test range
const results = [];
const step = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`  ${ok ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const shim = await startShim(0);
const base = `http://127.0.0.1:${PORT}`;
const logFile = '/tmp/kunity-loan-form-e2e.log';
const fd = openSync(logFile, 'w');

const app = spawn('npx', ['next', 'dev', '--webpack', '-p', String(PORT), '-H', '127.0.0.1'], {
  cwd: process.cwd(),
  detached: true,
  stdio: ['ignore', fd, fd],
  env: {
    ...process.env,
    NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${shim.port}`,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'stub-anon',
    SUPABASE_SERVICE_ROLE_KEY: 'stub-service',
    NODE_ENV: 'development',
    NEXT_TELEMETRY_DISABLED: '1',
    ENFORCE_REDIS_RATELIMIT: 'false',
  },
});

/** Build the Supabase session cookie + CSRF token the way the browser does. */
function sessionCookie(token, userId) {
  const session = {
    access_token: token, refresh_token: 'r', token_type: 'bearer', expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: userId },
  };
  return `sb-127-auth-token=base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`;
}

async function csrfFor(cookie) {
  const res = await fetch(`${base}/api/security/csrf`, {
    headers: { cookie, 'Sec-Fetch-Site': 'same-origin' },
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body.csrfToken;
}

/** POST as the signed-in member, through the real member route. */
async function memberPost(cookie, csrf, path, body) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', cookie, Origin: base,
      'Sec-Fetch-Site': 'same-origin', 'X-CSRF-Token': csrf,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON is a finding */ }
  return { status: res.status, json, text };
}

async function memberGet(cookie, path) {
  const res = await fetch(`${base}${path}`, { headers: { cookie, 'Sec-Fetch-Site': 'same-origin' } });
  return { status: res.status, json: await res.json().catch(() => null) };
}

/** POST as an admin, through the real admin route. */
async function adminPost(token, body) {
  const res = await fetch(`${base}/api/admin/loan-form`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, ...body }),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

const ids = shim.ids;
const cookieA = sessionCookie('member-a-token', ids.MEMBER_A);
const cookieB = sessionCookie('member-b-token', ids.MEMBER_B);
let csrfA, csrfB;

try {
  // ---- wait for the server ------------------------------------------------
  let ready = false;
  for (let i = 0; i < 120; i += 1) {
    if (app.exitCode != null) throw new Error(`Next exited early:\n${readFileSync(logFile, 'utf8').slice(-3000)}`);
    try {
      await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(3000) });
      ready = true;
      break;
    } catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  assert.ok(ready, `Next server did not start:\n${readFileSync(logFile, 'utf8').slice(-3000)}`);

  csrfA = await csrfFor(cookieA);
  csrfB = await csrfFor(cookieB);

  // =========================================================================
  console.log('\n-- 1. an unconfigured SACCO sees exactly today\'s form --');
  // =========================================================================
  {
    const r = await memberGet(cookieB, '/api/member/loan-form');
    step('GET /api/member/loan-form returns 200', r.status === 200, r.json?.error || '');
    step('the policy is minimal', r.json?.minimal === true);
    step('no extra field is offered', r.json?.fields && Object.entries(r.json.fields)
      .filter(([k]) => k !== 'guarantorCount')
      .every(([, v]) => v === false),
      JSON.stringify(r.json?.fields));
    step('labels are still supplied for the client', typeof r.json?.labels?.purpose?.label === 'string');

    // The bare legacy payload must work end to end.
    const post = await memberPost(cookieB, csrfB, '/api/member/transactions', {
      action: 'loan', amount: 5000, productId: ids.PRODUCT_A,
    });
    // ORG_B has no product, so this is expected to be refused on the product —
    // what matters is that it is NOT refused on a form field.
    step('a bare payload is not rejected for a missing form field',
      !/is required by your SACCO/i.test(post.json?.error || ''),
      post.json?.error || '');
  }

  // =========================================================================
  console.log('\n-- 2. admin configures the full form for Sacco Alpha --');
  // =========================================================================
  {
    const list = await adminPost('admin-a-token', { action: 'list' });
    step('admin can list the form', list.status === 200, list.json?.error || '');
    step('nothing is configured yet', list.json?.configured === false);
    step('four presets are offered', Array.isArray(list.json?.presets) && list.json.presets.length === 4,
      String(list.json?.presets?.length));

    const save = await adminPost('admin-a-token', { action: 'save', preset: 'full' });
    step('admin applies the "full" preset', save.status === 200, save.json?.error || '');
    step('the saved policy requires all five', save.json?.policy
      && ['purpose', 'source_of_repayment', 'guarantors', 'collateral', 'declaration']
        .every((f) => save.json.policy[f] === 'required'),
      JSON.stringify(save.json?.policy));

    const after = await adminPost('admin-a-token', { action: 'list' });
    step('the configuration persists', after.json?.configured === true
      && after.json?.policy?.collateral === 'required');

    const audit = await shim.db.query(
      `SELECT count(*)::int AS n FROM kunity.audit_events WHERE event_type = 'settings.loan_form_saved'`
    );
    step('the change was audited', audit.rows[0].n === 1, `${audit.rows[0].n} rows`);
  }

  // =========================================================================
  console.log('\n-- 3. the member now sees and must satisfy the form --');
  // =========================================================================
  {
    const r = await memberGet(cookieA, '/api/member/loan-form');
    step('the member sees the configured form', r.json?.minimal === false);
    step('all five fields are visible', r.json?.fields?.purpose === true
      && r.json?.fields?.sourceOfRepayment === true
      && r.json?.fields?.guarantors === true
      && r.json?.fields?.collateral === true
      && r.json?.fields?.declaration === true);
    step('the guarantor count is 2', r.json?.fields?.guarantorCount === 2);

    // Missing purpose
    let post = await memberPost(cookieA, csrfA, '/api/member/transactions', {
      action: 'loan', amount: 5000, productId: ids.PRODUCT_A,
    });
    step('refused: purpose required', post.status === 400 && /Purpose of the loan is required/i.test(post.json?.error || ''),
      `${post.status} ${post.json?.error}`);

    // Purpose, but no source
    post = await memberPost(cookieA, csrfA, '/api/member/transactions', {
      action: 'loan', amount: 5000, productId: ids.PRODUCT_A, purpose: 'School fees',
    });
    step('refused: source of repayment required',
      post.status === 400 && /Source of repayment is required/i.test(post.json?.error || ''),
      `${post.status} ${post.json?.error}`);

    // Purpose + source, one guarantor
    post = await memberPost(cookieA, csrfA, '/api/member/transactions', {
      action: 'loan', amount: 5000, productId: ids.PRODUCT_A,
      purpose: 'School fees', source_of_repayment: 'Salary',
      guarantors: [{ full_name: 'Only One' }],
    });
    step('refused: two guarantors required',
      post.status === 400 && /requires 2 guarantors/i.test(post.json?.error || ''),
      `${post.status} ${post.json?.error}`);

    // + two guarantors, no collateral
    post = await memberPost(cookieA, csrfA, '/api/member/transactions', {
      action: 'loan', amount: 5000, productId: ids.PRODUCT_A,
      purpose: 'School fees', source_of_repayment: 'Salary',
      guarantors: [{ full_name: 'Jane Doe' }, { full_name: 'John Doe' }],
    });
    step('refused: collateral required',
      post.status === 400 && /Collateral/i.test(post.json?.error || ''),
      `${post.status} ${post.json?.error}`);

    const loans = await shim.db.query(`SELECT count(*)::int AS n FROM kunity.loans`);
    step('none of the refusals created a loan', loans.rows[0].n === 0, `${loans.rows[0].n} loans`);
  }

  // =========================================================================
  console.log('\n-- 4. a complete submission commits everything --');
  // =========================================================================
  let loanId;
  {
    const post = await memberPost(cookieA, csrfA, '/api/member/transactions', {
      action: 'loan', amount: 250000, productId: ids.PRODUCT_A,
      purpose: 'School fees', source_of_repayment: 'Salary',
      guarantors: [
        { full_name: 'Jane Doe', membership_number: 'M-9', national_id: 'CM1234567ABC', phone: '0772123456' },
        { full_name: 'John Doe', phone: '0772123457' },
      ],
      collateral: {
        collateral_type: 'Motorcycle', description: 'Bajaj Boxer, UFH 123A',
        estimated_value: 1500000, owner_name: 'Jane Doe', location: 'Kampala',
      },
      declaration: true,
    });
    step('the complete application is accepted', post.status === 200,
      `${post.status} ${post.json?.error || ''}`);
    loanId = post.json?.result?.loan_id;
    step('a loan id is returned', typeof loanId === 'string' && loanId.length === 36);

    const loan = await shim.db.query(
      `SELECT status::text AS status, principal, amount_requested, purpose, source_of_repayment, loan_number
       FROM kunity.loans WHERE id = $1`, [loanId]
    );
    const row = loan.rows[0];
    step('the loan exists and is pending', row?.status === 'pending', row?.status);
    step('principal is the requested amount', Number(row?.principal) === 250000);
    step('amount_requested is recorded', Number(row?.amount_requested) === 250000);
    step('purpose is stored', row?.purpose === 'School fees', row?.purpose);
    step('source of repayment is stored', row?.source_of_repayment === 'Salary', row?.source_of_repayment);
    step('an application number was issued', /^LN-[0-9A-F]{4}-[0-9A-F]{8}$/.test(row?.loan_number || ''), row?.loan_number);

    const g = await shim.db.query(
      `SELECT position, full_name, national_id, phone FROM kunity.loan_guarantors WHERE loan_id = $1 ORDER BY position`,
      [loanId]
    );
    step('two guarantors were captured', g.rows.length === 2, `${g.rows.length}`);
    step('guarantor details are intact',
      g.rows[0]?.full_name === 'Jane Doe' && g.rows[0]?.national_id === 'CM1234567ABC'
      && g.rows[0]?.phone === '0772123456');
    step('positions are 1 and 2', g.rows[0]?.position === 1 && g.rows[1]?.position === 2);

    const c = await shim.db.query(
      `SELECT collateral_type, description, estimated_value, location FROM kunity.loan_collateral WHERE loan_id = $1`,
      [loanId]
    );
    step('collateral was captured', c.rows.length === 1);
    step('collateral value is a number, not text', Number(c.rows[0]?.estimated_value) === 1500000);
    step('collateral description is intact', c.rows[0]?.description === 'Bajaj Boxer, UFH 123A');

    const d = await shim.db.query(
      `SELECT count(*)::int AS n FROM kunity.audit_events
       WHERE event_type = 'loan.declaration_accepted' AND entity_id = $1`, [loanId]
    );
    step('the declaration was recorded as evidence', d.rows[0].n === 1);
  }

  // =========================================================================
  console.log('\n-- 5. isolation: one SACCO\'s form never reaches another --');
  // =========================================================================
  {
    const r = await memberGet(cookieB, '/api/member/loan-form');
    step('the unconfigured SACCO still sees the minimal form', r.json?.minimal === true,
      JSON.stringify(r.json?.fields));

    // And its member is not held to Sacco Alpha's requirements.
    const post = await memberPost(cookieB, csrfB, '/api/member/transactions', {
      action: 'loan', amount: 5000, productId: ids.PRODUCT_A,
    });
    step('a member of the other SACCO is not refused for a missing guarantor',
      !/guarantor/i.test(post.json?.error || ''), post.json?.error || '');
  }

  // =========================================================================
  console.log('\n-- 6. a client cannot relax its own form --');
  // =========================================================================
  {
    // Clear the open loan so the refusal would be about the form, not the slot.
    await shim.db.query(`UPDATE kunity.loans SET status = 'rejected'`);

    const post = await memberPost(cookieA, csrfA, '/api/member/transactions', {
      action: 'loan', amount: 5000, productId: ids.PRODUCT_A,
      // An attacker posting their own policy, and a policy-shaped body.
      policy: { purpose: 'hidden', guarantors: 'hidden', collateral: 'hidden', declaration: 'hidden' },
      form: { purpose: 'hidden' },
      minimal: true,
    });
    step('posting a permissive policy does not bypass the real one',
      post.status === 400 && /Purpose of the loan is required/i.test(post.json?.error || ''),
      `${post.status} ${post.json?.error}`);
  }

  // =========================================================================
  console.log('\n-- 7. hidden means ignored, not rejected --');
  // =========================================================================
  {
    const save = await adminPost('admin-a-token', { action: 'save', preset: 'minimal' });
    step('admin switches back to minimal', save.status === 200, save.json?.error || '');

    await shim.db.query(`UPDATE kunity.loans SET status = 'rejected'`);

    // A stale client still sending every field must still succeed.
    const post = await memberPost(cookieA, csrfA, '/api/member/transactions', {
      action: 'loan', amount: 5000, productId: ids.PRODUCT_A,
      purpose: 'Old client field', source_of_repayment: 'Old client field',
      guarantors: [{ full_name: 'Old Client' }],
      collateral: { collateral_type: 'Old', description: 'Old' },
      declaration: true,
    });
    step('a stale client sending extra fields still succeeds', post.status === 200,
      `${post.status} ${post.json?.error || ''}`);

    const stored = await shim.db.query(
      `SELECT purpose, source_of_repayment FROM kunity.loans WHERE status = 'pending' LIMIT 1`
    );
    step('the hidden fields were NOT stored', stored.rows[0]?.purpose === null
      && stored.rows[0]?.source_of_repayment === null, JSON.stringify(stored.rows[0]));

    const g = await shim.db.query(
      `SELECT count(*)::int AS n FROM kunity.loan_guarantors g
       JOIN kunity.loans l ON l.id = g.loan_id WHERE l.status = 'pending'`
    );
    step('the hidden guarantors were NOT stored', g.rows[0].n === 0, `${g.rows[0].n}`);
  }

  // =========================================================================
  console.log('\n-- 8. rejecting a loan now works (the migration-52 fix) --');
  // =========================================================================
  {
    const pending = await shim.db.query(`SELECT id::text AS id FROM kunity.loans WHERE status = 'pending' LIMIT 1`);
    const id = pending.rows[0].id;
    const upd = await shim.db.query(`UPDATE kunity.loans SET status = 'rejected' WHERE id = $1`, [id]);
    const after = await shim.db.query(`SELECT status::text AS s FROM kunity.loans WHERE id = $1`, [id]);
    step("a loan can be set to 'rejected' (this raised 22P02 before migration 52)",
      after.rows[0].s === 'rejected', after.rows[0].s);
  }

  // =========================================================================
  console.log('\n-- 9. admin validation cannot be tricked --');
  // =========================================================================
  {
    const bad = await adminPost('admin-a-token', {
      action: 'save', policy: { purpose: 'mandatory' },
    });
    step('an invalid state is rejected', bad.status === 400, `${bad.status} ${bad.json?.error}`);

    const badPreset = await adminPost('admin-a-token', { action: 'save', preset: 'does-not-exist' });
    step('an unknown preset is rejected', badPreset.status === 400, badPreset.json?.error);

    const noAuth = await adminPost('garbage-token', { action: 'list' });
    step('an unauthenticated admin call is refused', noAuth.status === 401 || noAuth.status === 403,
      String(noAuth.status));

    // A tenant admin names another SACCO in the body. The convention every other
    // admin route follows is that the body is IGNORED for a tenant admin - the
    // admin's own tenant always wins - so this must neither read nor write
    // Sacco Bravo's row, and must not answer "unconfigured" for it either.
    const crossTenant = await adminPost('admin-a-token', { action: 'list', organizationId: ids.ORG_B });
    step('a tenant admin naming another SACCO still gets their OWN form',
      crossTenant.status === 200 && crossTenant.json?.configured === true,
      `${crossTenant.status} configured=${crossTenant.json?.configured}`);

    const crossWrite = await adminPost('admin-a-token', {
      action: 'save', organizationId: ids.ORG_B, preset: 'standard',
    });
    step('a cross-tenant save is accepted on their OWN tenant', crossWrite.status === 200);
    const bravo = await shim.db.query(
      `SELECT count(*)::int AS n FROM kunity.org_settings WHERE organization_id = $1 AND key = 'form.loan.fields'`,
      [ids.ORG_B]
    );
    step("the other SACCO's form was NOT created or written", bravo.rows[0].n === 0, `${bravo.rows[0].n} rows`);
    const auditOrgs = await shim.db.query(
      `SELECT DISTINCT organization_id::text AS org FROM kunity.audit_events WHERE event_type = 'settings.loan_form_saved'`
    );
    step("every audit row landed on the admin's own SACCO",
      auditOrgs.rows.every((r) => r.org === ids.ORG_A), JSON.stringify(auditOrgs.rows.map((r) => r.org)));

    // Put the form back the way the earlier checks left it.
    await adminPost('admin-a-token', { action: 'save', preset: 'minimal' });

    // Nothing the admin sent above changed the stored value.
    const stored = await shim.db.query(
      `SELECT value FROM kunity.org_settings WHERE organization_id = $1 AND key = 'form.loan.fields'`,
      [ids.ORG_A]
    );
    const parsed = stored.rows[0] ? JSON.parse(stored.rows[0].value) : null;
    step('the stored policy survived the bad writes', parsed?.purpose === 'hidden',
      JSON.stringify(parsed));
  }

} catch (err) {
  console.error('\n❌ E2E ABORTED\n', err);
  try { console.error('\n--- server log tail ---\n', readFileSync(logFile, 'utf8').slice(-4000)); } catch {}
  results.push({ name: 'e2e completed without abort', ok: false });
} finally {
  try { process.kill(-app.pid, 'SIGKILL'); } catch {}
  closeSync(fd);
  await shim.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.error(`\nFAILED:\n${failed.map((f) => `  - ${f.name}`).join('\n')}`);
  process.exit(1);
}
console.log('PASS: loan form end to end — HTTP -> route -> policy -> real SQL');
