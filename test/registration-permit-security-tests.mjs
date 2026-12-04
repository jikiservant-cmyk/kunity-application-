/**
 * Migration 49 regression: direct Supabase Auth signup must not choose a
 * Kunity tenant. A valid join-code-issued, email-bound, single-use permit is
 * the only path to a pending member row.
 *
 * Run: node test/registration-permit-security-tests.mjs
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const migration = readFileSync(
  new URL('../supabase/migrations/49_registration_permit_tenant_binding.sql', import.meta.url),
  'utf8',
);

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_OK = '11111111-1111-4111-8111-111111111111';
const USER_REPLAY = '22222222-2222-4222-8222-222222222222';
const USER_DIRECT = '33333333-3333-4333-8333-333333333333';
const USER_WRONG_EMAIL = '44444444-4444-4444-8444-444444444444';

const db = new PGlite();
await db.exec(`
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
    SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid
  $$;
  CREATE TABLE auth.users (
    id uuid PRIMARY KEY,
    email text,
    raw_user_meta_data jsonb DEFAULT '{}'::jsonb
  );
  CREATE TYPE public.admin_role_enum AS ENUM ('member','sacco_admin','super_admin');
  CREATE TABLE public.admin_profiles (
    id uuid PRIMARY KEY,
    tenant_id text,
    role public.admin_role_enum NOT NULL,
    email text NOT NULL,
    app_type text NOT NULL DEFAULT 'sacco',
    full_name text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE SCHEMA kunity;
  CREATE TABLE kunity.organizations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL,
    code text NOT NULL,
    join_code text,
    is_active boolean DEFAULT true,
    deleted_at timestamptz
  );
  CREATE TABLE kunity.members (
    id uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES kunity.organizations(id),
    profile_id uuid,
    member_number text NOT NULL,
    first_name text,
    last_name text,
    other_names text,
    email text,
    status text DEFAULT 'pending',
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(),
    deleted_at timestamptz
  );
  GRANT USAGE ON SCHEMA kunity, public, auth TO anon, authenticated, service_role;
  GRANT ALL ON ALL TABLES IN SCHEMA kunity TO service_role;
  GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
  -- Mirror the historical org-directory grants that migration 49 must remove.
  GRANT SELECT ON kunity.organizations TO anon, authenticated;
  ALTER TABLE kunity.organizations ENABLE ROW LEVEL SECURITY;
  CREATE POLICY organizations_read_active ON kunity.organizations
    FOR SELECT TO anon, authenticated USING (is_active = true);
  INSERT INTO kunity.organizations (id, name, code, join_code, is_active) VALUES
    ('${ORG_A}', 'SACCO A', 'SACCOA', 'ABCDEFGHJK', true),
    ('${ORG_B}', 'SACCO B', 'SACCOB', 'JKLMNPQRST', false);
`);

await db.exec(migration);
await db.exec(`
  CREATE TRIGGER on_auth_user_insert_sacco_member
    AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.handle_sacco_member_signup();
`);

let passed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    passed++;
    console.log(`  ok - ${name}`);
  } catch (e) {
    console.error(`  FAIL - ${name}: ${e.message}`);
    throw e;
  }
};

const metadata = (extra = {}) => JSON.stringify({
  app_type: 'sacco',
  role: 'member',
  full_name: 'Test Member',
  ...extra,
});

console.log('registration permits');

await check('direct signup with a chosen tenant UUID is rejected and creates nothing', async () => {
  await assert.rejects(
    db.query(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
      ('${USER_DIRECT}', 'direct@example.test', '${metadata({ tenant_id: ORG_A })}'::jsonb)`),
    /invite is missing or invalid/i,
  );
  const users = await db.query(`SELECT count(*)::int n FROM auth.users WHERE id = '${USER_DIRECT}'`);
  const members = await db.query(`SELECT count(*)::int n FROM kunity.members WHERE id = '${USER_DIRECT}'`);
  assert.equal(users.rows[0].n, 0);
  assert.equal(members.rows[0].n, 0);
});

let validToken = '';
await check('service role can issue a permit for an active SACCO', async () => {
  await db.exec('SET ROLE service_role;');
  try {
    const r = await db.query(
      `SELECT * FROM kunity.issue_registration_permit('${ORG_A}', 'member@example.test', 900)`,
    );
    assert.equal(r.rows.length, 1);
    assert.match(r.rows[0].token, /^[0-9a-f]{64}$/);
    validToken = r.rows[0].token;
  } finally {
    await db.exec('RESET ROLE;');
  }
});

await check('the stored value is a hash, not the bearer token', async () => {
  const r = await db.query('SELECT token_hash FROM kunity.registration_permits');
  assert.equal(r.rows.length, 1);
  assert.notEqual(r.rows[0].token_hash, validToken);
  assert.match(r.rows[0].token_hash, /^[0-9a-f]{64}$/);
});

await check('permit cannot be issued for an inactive SACCO', async () => {
  await db.exec('SET ROLE service_role;');
  try {
    await assert.rejects(
      db.query(`SELECT * FROM kunity.issue_registration_permit('${ORG_B}', 'x@example.test', 900)`),
      /not accepting registrations/i,
    );
  } finally {
    await db.exec('RESET ROLE;');
  }
});

await check('browser roles cannot execute the issuing RPC', async () => {
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`SET ROLE ${role};`);
    try {
      await assert.rejects(
        db.query(`SELECT * FROM kunity.issue_registration_permit('${ORG_A}', 'x@example.test', 900)`),
        /permission denied/i,
      );
    } finally {
      await db.exec('RESET ROLE;');
    }
  }
});

await check('valid permit creates the member in the permit organization, not a supplied UUID', async () => {
  await db.query(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
    ('${USER_OK}', 'member@example.test', '${metadata({
      registration_token: validToken,
      tenant_id: ORG_B, // attacker-controlled decoy: must be ignored
    })}'::jsonb)`);
  const m = await db.query(`SELECT organization_id::text, status FROM kunity.members WHERE id = '${USER_OK}'`);
  assert.equal(m.rows[0].organization_id, ORG_A);
  assert.equal(m.rows[0].status, 'pending');
  const p = await db.query(`SELECT tenant_id, role::text FROM public.admin_profiles WHERE id = '${USER_OK}'`);
  assert.equal(p.rows[0].tenant_id, ORG_A);
  assert.equal(p.rows[0].role, 'member');
});

await check('replaying the same permit for another user is rejected atomically', async () => {
  await assert.rejects(
    db.query(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
      ('${USER_REPLAY}', 'member@example.test', '${metadata({ registration_token: validToken })}'::jsonb)`),
    /already used|invalid, expired/i,
  );
  const users = await db.query(`SELECT count(*)::int n FROM auth.users WHERE id = '${USER_REPLAY}'`);
  const members = await db.query(`SELECT count(*)::int n FROM kunity.members WHERE id = '${USER_REPLAY}'`);
  assert.equal(users.rows[0].n, 0);
  assert.equal(members.rows[0].n, 0);
});

await check('permit is bound to the email it was issued for', async () => {
  await db.exec('SET ROLE service_role;');
  let token;
  try {
    const r = await db.query(
      `SELECT * FROM kunity.issue_registration_permit('${ORG_A}', 'right@example.test', 900)`,
    );
    token = r.rows[0].token;
  } finally {
    await db.exec('RESET ROLE;');
  }
  await assert.rejects(
    db.query(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
      ('${USER_WRONG_EMAIL}', 'wrong@example.test', '${metadata({ registration_token: token })}'::jsonb)`),
    /invalid, expired, or already used/i,
  );
});

await check('expired permits are refused', async () => {
  const expiredToken = 'ab'.repeat(32);
  await db.exec(`INSERT INTO kunity.registration_permits
    (token_hash, organization_id, email, expires_at)
    VALUES (encode(sha256(convert_to('${expiredToken}', 'UTF8')), 'hex'),
            '${ORG_A}', 'expired@example.test', now() - interval '1 minute')`);
  await assert.rejects(
    db.query(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
      ('55555555-5555-4555-8555-555555555555', 'expired@example.test',
       '${metadata({ registration_token: expiredToken })}'::jsonb)`),
    /invalid, expired, or already used/i,
  );
});

await check('anonymous clients have no organization directory access', async () => {
  await db.exec('SET ROLE anon;');
  try {
    await assert.rejects(db.query('SELECT id, name FROM kunity.organizations'), /permission denied/i);
  } finally {
    await db.exec('RESET ROLE;');
  }
});

await check('a member can read only id/name of their own organization', async () => {
  await db.exec(`SET ROLE authenticated; SET request.jwt.claim.sub = '${USER_OK}';`);
  try {
    const own = await db.query('SELECT id::text, name FROM kunity.organizations');
    assert.deepEqual(own.rows, [{ id: ORG_A, name: 'SACCO A' }]);
    await assert.rejects(
      db.query('SELECT join_code FROM kunity.organizations'),
      /permission denied/i,
    );
  } finally {
    await db.exec('RESET ROLE; RESET request.jwt.claim.sub;');
  }
});

await db.close();
console.log(`\n${passed} registration-permit checks passed`);