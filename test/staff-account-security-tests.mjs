/**
 * Staff roles, account-security gates, and migration 51.
 *
 * Covers the two boundaries that must never regress:
 *   - a staff role only receives its named capability (approval != disbursement)
 *   - invited users can set a password once; established users cannot use the
 *     invitation path to bypass the current-password check.
 *
 * Run: node test/staff-account-security-tests.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

import {
  INVITABLE_STAFF_ROLES,
  STAFF_ROLE_LABELS,
  hasAdminPermission,
  isFullAdminRole,
  isInvitableStaffRole,
  isStaffRole,
  landingPathForRole,
  permissionsForRole,
} from '../lib/admin-roles.ts';
import {
  normalizeAccountEmail,
  validateNewPassword,
} from '../lib/app-origin.ts';

register(new URL('./lib/ts-resolve-hooks.mjs', import.meta.url));
const { verifyAdminAndTenant } = await import('../lib/admin-auth.ts');

const results = [];
function record(name, pass, detail = '') {
  results.push({ name, pass, detail });
  console.log(`  ${pass ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

console.log('\n-- role matrix --');
record('SACCO admin is a full admin', isFullAdminRole('sacco_admin'));
record('loan officer is staff but not a full admin', isStaffRole('loan_officer') && !isFullAdminRole('loan_officer'));
record('cashier is staff but not a full admin', isStaffRole('cashier') && !isFullAdminRole('cashier'));
record('auditor is staff but not a full admin', isStaffRole('auditor') && !isFullAdminRole('auditor'));
record('plain member is not staff', !isStaffRole('member'));
record('unknown/viewer role is not staff', !isStaffRole('viewer'));
record('loan officer can review loans', hasAdminPermission('loan_officer', 'loans:review'));
record('loan officer cannot disburse loans', !hasAdminPermission('loan_officer', 'loans:disburse'));
record('loan officer can view reports', hasAdminPermission('loan_officer', 'reports:export'));
record('cashier can disburse loans', hasAdminPermission('cashier', 'loans:disburse'));
record('cashier cannot approve loans', !hasAdminPermission('cashier', 'loans:review'));
record('cashier can view reports', hasAdminPermission('cashier', 'reports:export'));
record('cashier cannot manage staff', !hasAdminPermission('cashier', 'staff:manage'));
record('auditor can export reports', hasAdminPermission('auditor', 'reports:export'));
record('auditor cannot change settings', !hasAdminPermission('auditor', 'settings:manage'));
record('every staff role can secure its own account', ['sacco_admin', 'loan_officer', 'cashier', 'auditor'].every((r) => hasAdminPermission(r, 'account:security')));
record('staff roles land in /admin', ['sacco_admin', 'loan_officer', 'cashier', 'auditor'].every((r) => landingPathForRole(r) === '/admin'));
record('members land in /member', landingPathForRole('member') === '/member');
record('only the three staff positions are invitable', INVITABLE_STAFF_ROLES.join(',') === 'loan_officer,cashier,auditor');
record('every invitable role has a label', INVITABLE_STAFF_ROLES.every((r) => !!STAFF_ROLE_LABELS[r]));
record('invitable role guard rejects sacco_admin', !isInvitableStaffRole('sacco_admin'));
record('permissions list is a copy', (() => {
  const p = permissionsForRole('cashier');
  p.push('staff:manage');
  return !permissionsForRole('cashier').includes('staff:manage');
})());

console.log('\n-- account input validation --');
record('valid email is normalized', normalizeAccountEmail('  Jane@Example.COM ') === 'jane@example.com');
record('invalid email is rejected', normalizeAccountEmail('not-an-email') === null);
record('whitespace email is rejected', normalizeAccountEmail('a b@example.com') === null);
record('11-character password is rejected', !validateNewPassword('12345678901').ok);
record('12-character password is accepted', validateNewPassword('123456789012').ok);
record('73-byte password is rejected', !validateNewPassword('a'.repeat(73)).ok);
record('non-string password is rejected', !validateNewPassword(undefined).ok);

console.log('\n-- verifyAdminAndTenant capability gate --');
function mockClient(profile, options = {}) {
  return {
    auth: {
      async getUser() {
        return { data: { user: { id: 'user-1', email: 'staff@example.test' } }, error: null };
      },
    },
    from(table) {
      assert.equal(table, 'admin_profiles');
      const state = { columns: '' };
      return {
        select(columns) { state.columns = columns; return this; },
        eq() { return this; },
        async maybeSingle() {
          if (options.missingIsActive && state.columns.includes('is_active')) {
            return { data: null, error: { code: '42703', message: 'column does not exist' } };
          }
          if (options.lookupError) {
            return { data: null, error: { code: 'XX000', message: 'lookup failed' } };
          }
          if (state.columns === 'id, role, tenant_id') {
            const { is_active, ...legacy } = profile;
            return { data: legacy, error: null };
          }
          return { data: profile, error: null };
        },
      };
    },
  };
}
const profile = (role, extra = {}) => ({
  id: 'user-1', role, tenant_id: 'org-1', is_active: true, ...extra,
});
const verify = (p, opts) => verifyAdminAndTenant(mockClient(p, opts?.client), 'token', opts?.verify);

{
  const full = await verify(profile('sacco_admin'));
  record('default verifier still admits full SACCO admin', full.status === 200);

  const legacy = await verify(profile('loan_officer'));
  record('default verifier still refuses staff (existing admin routes stay admin-only)', legacy.status === 403);

  const review = await verify(profile('loan_officer'), { verify: { permission: 'loans:review' } });
  record('loan officer passes explicit review permission', review.status === 200);

  const noDisburse = await verify(profile('loan_officer'), { verify: { permission: 'loans:disburse' } });
  record('loan officer fails explicit disburse permission', noDisburse.status === 403);

  const disburse = await verify(profile('cashier'), { verify: { permission: 'loans:disburse' } });
  record('cashier passes explicit disburse permission', disburse.status === 200);

  const cashierReview = await verify(profile('cashier'), { verify: { permission: 'loans:review' } });
  record('cashier fails review permission', cashierReview.status === 403);

  const auditor = await verify(profile('auditor'), { verify: { permission: 'reports:export' } });
  record('auditor passes report permission', auditor.status === 200);

  const inactive = await verify(profile('loan_officer', { is_active: false }), { verify: { permission: 'loans:review' } });
  record('deactivated staff member is refused', inactive.status === 403);

  const rolling = await verify(profile('loan_officer'), {
    client: { missingIsActive: true },
    verify: { permission: 'loans:review' },
  });
  record('pre-migration schema falls back without locking staff out', rolling.status === 200);

  const member = await verify(profile('member'), { verify: { permission: 'console:view' } });
  record('member role cannot enter admin console permission', member.status === 403);

  const pendingProfile = profile('loan_officer', {
    invited_by: 'admin-1',
    invited_at: '2026-01-01T00:00:00Z',
    password_initialized_at: null,
  });
  const pendingReview = await verify(pendingProfile, { verify: { permission: 'loans:review' } });
  record('pending invited staff cannot use normal permissions before password setup', pendingReview.status === 403);

  const pendingSetup = await verify(pendingProfile, {
    verify: { permission: 'account:security', allowPendingPasswordSetup: true },
  });
  record('invitation completion is the only pending-session exception', pendingSetup.status === 200);

  const initializedReview = await verify(
    { ...pendingProfile, password_initialized_at: '2026-01-02T00:00:00Z' },
    { verify: { permission: 'loans:review' } }
  );
  record('initialized staff can use assigned permissions', initializedReview.status === 200);
}

console.log('\n-- invitation/password wiring --');
{
  const staffRoute = readFileSync('app/api/admin/staff/route.ts', 'utf8');
  const staffUi = readFileSync('app/admin/StaffSettings.tsx', 'utf8');
  const complete = readFileSync('app/api/admin/account/complete-invite/route.ts', 'utf8');
  const account = readFileSync('app/api/admin/account/security/route.ts', 'utf8');
  const invitePage = readFileSync('app/auth/accept-invite/page.tsx', 'utf8');
  const authPage = readFileSync('app/auth/page.tsx', 'utf8');
  const dataRoute = readFileSync('app/api/admin/data/route.ts', 'utf8');
  const middleware = readFileSync('lib/supabase-middleware.ts', 'utf8');
  const workspaceRoute = readFileSync('app/api/auth/workspace/route.ts', 'utf8');
  const loansRoute = readFileSync('app/api/admin/loans/route.ts', 'utf8');
  const exportRoute = readFileSync('app/api/admin/export/route.ts', 'utf8');
  const migration = readFileSync('supabase/migrations/51_staff_roles_and_account_security.sql', 'utf8');

  record('staff route requires staff:manage', /permission: 'staff:manage'/.test(staffRoute));
  record('staff route derives tenant from verified profile', /auth\.isGlobalAdmin[\s\S]*?organizationId \|\| auth\.tenantId[\s\S]*?: auth\.tenantId/.test(staffRoute));
  record('invite does not put role/app_type in client metadata', !/data:\s*\{[^}]*app_type/.test(staffRoute) && !/data:\s*\{[^}]*role/.test(staffRoute));
  record('invite binds profile to server-selected tenant', /tenant_id: targetOrgId/.test(staffRoute));
  record('no-email invitations use Supabase generateLink', /delivery === 'link'/.test(staffRoute) && /type: 'invite'/.test(staffRoute) && /generateLink\(/.test(staffRoute));
  record('staff invites create a fresh Auth identity without sending email', /auth\.admin\.createUser\(/.test(staffRoute) && /email_confirm: false/.test(staffRoute));
  record('existing staff email check is not limited to the caller tenant', /\.eq\('email', email\)\s*\.limit\(1\)/.test(staffRoute));
  record('generated links are HTTPS-only and are not audit payloads', /function secureActionLink/.test(staffRoute) && /protocol === 'https:'/.test(staffRoute) && !/newData:\s*\{[^}]*inviteLink/.test(staffRoute));
  record('setup links are limited to pending staff in the caller tenant', /action === 'setup_link'/.test(staffRoute) && /target\.tenant_id !== targetOrgId/.test(staffRoute) && /target\.password_initialized_at/.test(staffRoute));
  const setupMismatch = staffRoute.match(/if \(generatedUserId !== userId\) \{[\s\S]*?\n      \}/)?.[0] || '';
  record('setup-link identity mismatch never deletes an unowned Auth user', setupMismatch.length > 0 && !/deleteUser/.test(setupMismatch));
  record('staff UI keeps the bearer link in memory for one-time display', /setInviteLink\(data\.inviteLink\)/.test(staffUi) && /navigator\.clipboard\.writeText\(inviteLink\)/.test(staffUi) && !/localStorage\.setItem\([^)]*inviteLink/.test(staffUi));
  const inviteRoleSelect = staffUi.match(/<select\s+id="staff-role"[\s\S]*?<\/select>/)?.[0] || '';
  record('staff position is a dropdown, not a free-text input', inviteRoleSelect.length > 0);
  record('position dropdown only offers the allowed staff roles', /INVITABLE_STAFF_ROLES\.map/.test(inviteRoleSelect) && !/sacco_admin|super_admin|system_admin/.test(inviteRoleSelect));
  record('first-password route requires invitation provenance', /profile\?\.invited_at/.test(complete) && /profile\?\.invited_by/.test(complete));
  record('first-password route is single-use', /password_initialized_at/.test(complete) && /\.is\('password_initialized_at', null\)/.test(complete));
  record('pending setup sessions are blocked from normal API permissions', /allowPendingPasswordSetup/.test(complete) && /pendingPasswordSetup/.test(readFileSync('lib/admin-auth.ts', 'utf8')));
  record('middleware redirects pending setup sessions to the password page', /passwordSetupPending[\s\S]*?\/auth\/accept-invite/.test(middleware));
  record('workspace routing sends pending setup sessions to the password page', /passwordSetupPending[\s\S]*?\/auth\/accept-invite/.test(workspaceRoute));
  record('first-password route updates Auth as the invited user, not service role', /auth\.updateUser\(\{ password \}\)/.test(complete) && !/auth\.admin\.updateUserById/.test(complete));
  record('invitation completion requires confirmed global session revocation', /auth\.admin\.signOut\([\s\S]*?'global'/.test(complete) && /sessionRevocationConfirmed/.test(complete));
  record('invite page establishes a fresh session and handles unconfirmed revocation', /establishFreshInvitationSession/.test(invitePage) && /previousSessionsRevoked/.test(invitePage));
  record('invite page uses authenticated status route, not browser table access', /action: 'status'/.test(invitePage) && !/from\('admin_profiles'\)/.test(invitePage));
  record('login resolves role through the server, not browser table access', /\/api\/auth\/workspace/.test(authPage) && !/from\('admin_profiles'\)/.test(authPage));
  record('normal password change re-authenticates current password', /reauthenticate\(email, body\.currentPassword\)/.test(account));
  record('normal email change goes through user-scoped Auth updateUser', /reauth\.client\.auth\.updateUser\(/.test(account));
  record('console bootstrap is permission-filtered, not just hidden in the UI', /members: canManageMembers \? membersList : \[\]/.test(dataRoute) && /allLoans: canViewLoanBook \? tenantLoans : \[\]/.test(dataRoute));
  record('tenant-less staff cannot self-bind through the admin onboarding fallback', /if \(!orgId && fullAdmin\)/.test(dataRoute));
  record('loan approval and disbursement require separate permissions', /status === 'disbursed' \? 'loans:disburse' : 'loans:review'/.test(loansRoute));
  record('book exports require report permission', /permission: 'reports:export'/.test(exportRoute));
  record('migration adds all three role labels', ['loan_officer', 'cashier', 'auditor'].every((r) => migration.includes(`'${r}'`)));
  record('migration adds deactivation and one-time setup columns', /is_active/.test(migration) && /password_initialized_at/.test(migration));
  record('email trigger never updates role or tenant', (() => {
    const fn = migration.slice(migration.indexOf('CREATE OR REPLACE FUNCTION public.sync_admin_profile_email_from_auth_user'));
    return !/SET[\s\S]*?role\s*=/.test(fn) && !/SET[\s\S]*?tenant_id\s*=/.test(fn);
  })());
}

console.log('\n-- migration 51 applies twice and syncs email only --');
{
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  await db.exec(`
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (
      id uuid PRIMARY KEY,
      email text,
      raw_user_meta_data jsonb DEFAULT '{}'::jsonb
    );
    DO $roles$ BEGIN
      BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END;
      BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END;
      BEGIN CREATE ROLE service_role NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END;
    END $roles$;
    CREATE TYPE public.admin_role_enum AS ENUM ('member','sacco_admin','super_admin');
    CREATE TABLE public.admin_profiles (
      id uuid PRIMARY KEY,
      role public.admin_role_enum NOT NULL,
      tenant_id text,
      email text NOT NULL,
      app_type text NOT NULL DEFAULT 'sacco',
      full_name text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  const migration = readFileSync('supabase/migrations/51_staff_roles_and_account_security.sql', 'utf8');
  await db.exec(migration);
  await db.exec(migration);

  const labels = (await db.query(
    `SELECT e.enumlabel FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
     JOIN pg_enum e ON e.enumtypid=t.oid
     WHERE n.nspname='public' AND t.typname='admin_role_enum'`
  )).rows.map((r) => r.enumlabel);
  record('migration is idempotent and adds staff enum labels', ['loan_officer', 'cashier', 'auditor'].every((r) => labels.includes(r)));

  const columns = (await db.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema='public' AND table_name='admin_profiles'`
  )).rows.map((r) => r.column_name);
  record('staff lifecycle columns exist', ['is_active', 'invited_by', 'invited_at', 'password_initialized_at'].every((c) => columns.includes(c)));

  const userId = '11111111-1111-4111-8111-111111111111';
  const schoolId = '22222222-2222-4222-8222-222222222222';
  await db.exec(`
    INSERT INTO public.admin_profiles (id, role, tenant_id, email, app_type)
    VALUES
      ('${userId}', 'sacco_admin', 'org-1', 'old@example.test', 'sacco'),
      ('${schoolId}', 'member', 'school-1', 'school-old@example.test', 'school');
    INSERT INTO auth.users (id, email, raw_user_meta_data)
    VALUES
      ('${userId}', 'old@example.test', '{"role":"member"}'::jsonb),
      ('${schoolId}', 'school-old@example.test', '{}'::jsonb);
    UPDATE auth.users
    SET email = 'new@example.test',
        raw_user_meta_data = '{"role":"super_admin","tenant_id":"org-evil"}'::jsonb
    WHERE id = '${userId}';
    UPDATE auth.users SET email = 'school-new@example.test' WHERE id = '${schoolId}';
  `);
  const row = (await db.query(
    `SELECT email, role::text, tenant_id, is_active FROM public.admin_profiles WHERE id='${userId}'`
  )).rows[0];
  record('confirmed Auth email syncs to admin profile', row.email === 'new@example.test');
  record('email sync does not alter role', row.role === 'sacco_admin');
  record('email sync does not alter tenant', row.tenant_id === 'org-1');
  record('staff profiles default active', row.is_active === true);

  const schoolEmail = (await db.query(
    `SELECT email FROM public.admin_profiles WHERE id='${schoolId}'`
  )).rows[0].email;
  record('non-Kunity app profiles are not touched by the email trigger', schoolEmail === 'school-old@example.test');

  await db.close();
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('\nFAILED:');
  for (const f of failed) console.log(`  - ${f.name}${f.detail ? ` (${f.detail})` : ''}`);
  process.exitCode = 1;
}