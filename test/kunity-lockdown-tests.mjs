// Encodes the kunity lockdown invariant as a local regression test.
//
// The live database on 2026-12-02 was verified to have:
//   * zero INSERT/UPDATE/DELETE/TRUNCATE grants to anon/authenticated on any
//     kunity table,
//   * zero column-level write grants,
//   * every money RPC limited to postgres/service_role.
//
// `31_kunity_lockdown_assertions.sql` turns those three facts into SQL
// assertions so the database itself refuses to drift silently. This file
// runs the same three checks against a PGlite fixture built to match the
// live grant layout, and proves each assertion FAILS when the layout is
// broken. An assertion that cannot fail is not a control.
//
// Run: node test/kunity-lockdown-tests.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const MIGRATION = readFileSync(
  new URL('../supabase/migrations/live-2026-11-30/31_kunity_lockdown_assertions.sql', import.meta.url),
  'utf8',
);

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  FAIL ${name} — ${err.message}`);
  }
}

// Same shape as live: tables exist, residual write policies exist, but the
// grants are revoked. That combination is exactly what the assertions guard.
const BASE = `
  create role anon;
  create role authenticated;
  create role service_role;
  create schema kunity;
  -- stand in for auth.uid(); must exist before any policy references it
  create function auth_uid() returns uuid language sql stable as $$ select null::uuid $$;
  create table kunity.member_savings (id uuid primary key default gen_random_uuid(), member_id uuid, status text);
  create table kunity.accounts (id uuid primary key default gen_random_uuid(), member_id uuid, cached_balance numeric default 0);
  create table kunity.profiles (id uuid primary key, is_platform_admin boolean default false, roles text[]);
  create table kunity.money_idempotency_keys (id uuid primary key default gen_random_uuid());
  grant usage on schema kunity to anon, authenticated, service_role;
  -- reads only, exactly like live
  grant select on kunity.member_savings, kunity.accounts, kunity.profiles to authenticated;
  -- the residual policies live still carries (they grant nothing without a grant)
  alter table kunity.member_savings enable row level security;
  create policy member_savings_update_own on kunity.member_savings for update to authenticated
    using (member_id = auth_uid()) with check (member_id = auth_uid());
  create policy member_savings_delete_own on kunity.member_savings for delete to authenticated
    using (member_id = auth_uid());
  create policy profiles_update_own on kunity.profiles for update to authenticated
    using (id = auth_uid()) with check (id = auth_uid());

  -- a money RPC, including its grants
  create function kunity.member_withdraw_atomic(p_member_id uuid, p_amount numeric) returns jsonb
    language sql security definer as $$ select '{}'::jsonb $$;
  revoke all on function kunity.member_withdraw_atomic(uuid, numeric) from public;
  grant execute on function kunity.member_withdraw_atomic(uuid, numeric) to service_role;
`;

async function freshDb() {
  const db = new PGlite();
  await db.exec(BASE);
  await db.exec(MIGRATION.replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, ''));
  return db;
}

console.log('Assertions pass on a layout that matches live:');

await check('no member write grants -> ok', async () => {
  const db = await freshDb();
  const r = await db.query('select kunity.assert_no_member_write_grants() as v');
  assert.match(r.rows[0].v, /^ok:/);
});

await check('money RPCs are service_role only -> ok', async () => {
  const db = await freshDb();
  const r = await db.query('select kunity.assert_money_rpcs_service_only() as v');
  assert.match(r.rows[0].v, /^ok:/);
});

await check('no column write grants -> ok', async () => {
  const db = await freshDb();
  const r = await db.query('select kunity.assert_no_column_write_grants() as v');
  assert.match(r.rows[0].v, /^ok:/);
});

console.log('\nAssertions fire when the lockdown is broken (the point of them):');

await check('a stray GRANT UPDATE on member_savings is caught', async () => {
  const db = await freshDb();
  await db.exec('grant update on kunity.member_savings to authenticated');
  await assert.rejects(
    db.query('select kunity.assert_no_member_write_grants()'),
    /lockdown broken: member write grant present on member_savings/,
  );
});

await check('a stray GRANT DELETE on profiles is caught', async () => {
  const db = await freshDb();
  await db.exec('grant delete on kunity.profiles to authenticated');
  await assert.rejects(
    db.query('select kunity.assert_no_member_write_grants()'),
    /lockdown broken/,
  );
});

await check('the anon role is covered too, not just authenticated', async () => {
  const db = await freshDb();
  await db.exec('grant insert on kunity.accounts to anon');
  await assert.rejects(
    db.query('select kunity.assert_no_member_write_grants()'),
    /lockdown broken: member write grant present on accounts \(anon\)/,
  );
});

await check('a one-column GRANT UPDATE is caught', async () => {
  const db = await freshDb();
  await db.exec('grant update (cached_balance) on kunity.accounts to authenticated');
  await assert.rejects(
    db.query('select kunity.assert_no_column_write_grants()'),
    /lockdown broken: column-level write grant accounts.cached_balance/,
  );
});

await check('GRANT EXECUTE on a money RPC is caught', async () => {
  const db = await freshDb();
  await db.exec('grant execute on function kunity.member_withdraw_atomic(uuid, numeric) to authenticated');
  await assert.rejects(
    db.query('select kunity.assert_money_rpcs_service_only()'),
    /lockdown broken: member-executable money RPC member_withdraw_atomic/,
  );
});

await check('PUBLIC EXECUTE on a money RPC is caught', async () => {
  const db = await freshDb();
  await db.exec('grant execute on function kunity.member_withdraw_atomic(uuid, numeric) to public');
  await assert.rejects(
    db.query('select kunity.assert_money_rpcs_service_only()'),
    /lockdown broken: member-executable money RPC/,
  );
});

console.log('\nThe residual policies are inert, and this is what keeps them inert:');

await check('the residual policies exist but confer nothing without a grant', async () => {
  const db = await freshDb();
  const pols = await db.query(
    `select count(*)::int n from pg_policies where schemaname='kunity' and cmd in ('UPDATE','DELETE')`);
  assert.ok(pols.rows[0].n > 0, 'the fixture must actually carry residual write policies');

  const grantless = await db.query(`
    select c.relname,
           has_table_privilege('authenticated', c.oid, 'UPDATE') as upd,
           has_table_privilege('authenticated', c.oid, 'DELETE') as del
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname='kunity' and c.relkind='r'`);
  for (const row of grantless.rows) {
    assert.equal(row.upd, false, `${row.relname} must not grant UPDATE`);
    assert.equal(row.del, false, `${row.relname} must not grant DELETE`);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
