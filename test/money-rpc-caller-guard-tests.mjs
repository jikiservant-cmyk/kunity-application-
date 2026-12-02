// Proves the caller guard does its job WITHOUT breaking the service role.
//
// The scenario being modelled is exactly the one that motivated the change:
// someone mistakenly grants EXECUTE on a money RPC to `authenticated`. Before
// the guard, any signed-in member could pass another member's id and act on
// their money. After the guard, the same call must be refused.
//
// The test deliberately GRANTS execute here. That is the point: the guard has
// to hold even when the grant-layer control has already failed.
//
// Run: node test/money-rpc-caller-guard-tests.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const GUARD = readFileSync(
  new URL('../supabase/migrations/live-2026-11-30/32_money_rpc_caller_guard.sql', import.meta.url),
  'utf8',
);
const BODIES = readFileSync(
  new URL('../supabase/migrations/live-2026-11-30/32b_member_rpc_caller_guard.sql', import.meta.url),
  'utf8',
);

const ALICE = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';
const ORG = '33333333-3333-3333-3333-333333333333';
const PROD = '44444444-4444-4444-4444-444444444444';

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

// Reduce the live schema to what the guard and the three function heads need.
// The functions are replaced with thin bodies that ONLY call the guard, so the
// test isolates the guard's decision rather than re-testing the money engine
// (which the existing money suites already cover).
const FIXTURE = `
  create role anon;
  create role authenticated;
  create role service_role;
  create schema auth;
  create function auth.uid() returns uuid language sql stable
    as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
  create schema kunity;
  grant usage on schema kunity to anon, authenticated, service_role;
`;

async function freshDb() {
  const db = new PGlite();
  await db.exec(FIXTURE);

  // The roles must exist before the guard's pg_roles lookup can see them.
  await db.exec(`
    create table kunity.guarded_hits (id serial primary key, member_id uuid, caller text);
  `);

  // Install the real guard verbatim.
  await db.exec(GUARD.replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, ''));
  // The live guard REVOKEs from anon/authenticated; the test needs to call it
  // through wrapper functions, which run as the session role, so re-grant for
  // the duration of the test. This models "the grant was already broken".
  await db.exec(`grant execute on function kunity._assert_caller_may_act_for(uuid) to anon, authenticated, service_role;`);
  await db.exec(`grant execute on function kunity._request_role_claim() to anon, authenticated, service_role;`);

  // Wrapper standing in for each money RPC: guard first, then a visible effect.
  await db.exec(`
    create function kunity.probe_withdraw(p_member_id uuid) returns jsonb
    language plpgsql security definer set search_path to 'pg_catalog','kunity','pg_temp' as $f$
    begin
      perform kunity._assert_caller_may_act_for(p_member_id);
      insert into kunity.guarded_hits (member_id, caller) values (p_member_id, current_user);
      return jsonb_build_object('ok', true);
    end; $f$;
    grant execute on function kunity.probe_withdraw(uuid) to anon, authenticated, service_role;
  `);
  return db;
}

async function asMember(db, memberId, sql) {
  await db.exec('begin');
  try {
    await db.exec('set local role authenticated');
    await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [memberId]);
    return await db.query(sql);
  } finally {
    await db.exec('rollback');
  }
}

console.log('Cross-member attempts are refused (the hole this closes):');

await check('member A cannot act for member B', async () => {
  const db = await freshDb();
  await assert.rejects(
    asMember(db, ALICE, `select kunity.probe_withdraw('${BOB}')`),
    /only act on your own account/,
  );
});

await check('and no row was written by the refused call', async () => {
  const db = await freshDb();
  await assert.rejects(asMember(db, ALICE, `select kunity.probe_withdraw('${BOB}')`));
  const n = await db.query('select count(*)::int n from kunity.guarded_hits');
  assert.equal(n.rows[0].n, 0);
});

await check('member A acting for themselves is still allowed', async () => {
  const db = await freshDb();
  const r = await asMember(db, ALICE, `select kunity.probe_withdraw('${ALICE}') as v`);
  assert.equal(r.rows[0].v.ok, true);
});

await check('the refusal names no member ids (no enumeration oracle)', async () => {
  const db = await freshDb();
  try {
    await asMember(db, ALICE, `select kunity.probe_withdraw('${BOB}')`);
    assert.fail('should have thrown');
  } catch (err) {
    assert.ok(!err.message.includes(BOB), 'error must not echo the target id');
    assert.ok(!err.message.includes(ALICE), 'error must not echo the caller id');
  }
});

await check('a null uid with an authenticated role claim is refused (claim-stripping)', async () => {
  const db = await freshDb();
  await db.exec('begin');
  try {
    await db.exec('set local role authenticated');
    // uid deliberately absent, but the role claim says this is a member session
    await db.query(`select set_config('request.jwt.claim.role', 'authenticated', false)`);
    await assert.rejects(
      db.query(`select kunity.probe_withdraw('${BOB}')`),
      /requires a signed-in member/,
    );
  } finally {
    await db.exec('rollback');
  }
});

console.log('\nService-role and identity-less sessions are NOT broken:');

await check('a session with no JWT identity can act for any member', async () => {
  const db = await freshDb();
  const r = await db.query(`select kunity.probe_withdraw('${BOB}') as v`);
  assert.equal(r.rows[0].v.ok, true);
});

await check('a service_role caller can act for any member', async () => {
  const db = await freshDb();
  const r = await asMember(db, null, `select kunity.probe_withdraw('${BOB}') as v`).catch(() => null);
  // run explicitly as service_role instead
  await db.exec('begin');
  try {
    await db.exec('set local role service_role');
    const r2 = await db.query(`select kunity.probe_withdraw('${BOB}') as v`);
    assert.equal(r2.rows[0].v.ok, true);
  } finally {
    await db.exec('rollback');
  }
});

await check('a superuser caller can act for any member', async () => {
  const db = await freshDb();
  const r = await db.query(`select kunity.probe_withdraw('${BOB}') as v`);
  assert.equal(r.rows[0].v.ok, true);
});

await check('member acting for themselves never depends on the grant being absent', async () => {
  const db = await freshDb();
  // grant is present in the fixture; self-service still works
  const r = await asMember(db, ALICE, `select kunity.probe_withdraw('${ALICE}') as v`);
  assert.equal(r.rows[0].v.ok, true);
});

console.log('\nGuard shape:');

await check('the guard is SECURITY DEFINER with a pinned search_path', async () => {
  const db = await freshDb();
  const r = await db.query(`
    select prosecdef as secdef, proconfig::text as cfg
    from pg_proc where proname = '_assert_caller_may_act_for'`);
  assert.equal(r.rows[0].secdef, true);
  assert.match(r.rows[0].cfg, /search_path=pg_catalog, kunity, pg_temp/);
});

await check('the guard is not callable by request roles in the real migration', async () => {
  // Read the migration text: it must REVOKE from PUBLIC, anon, authenticated.
  assert.match(GUARD, /REVOKE ALL ON FUNCTION kunity\._assert_caller_may_act_for\(uuid\) FROM PUBLIC, anon, authenticated/);
});

console.log('\nOverloads are covered (the bypass the assertion found):');

await check('the legacy 4-arg loan-apply overload also calls the guard', async () => {
  const legacy = readFileSync(
    new URL('../supabase/migrations/live-2026-11-30/32c_legacy_loan_apply_guard.sql', import.meta.url),
    'utf8',
  );
  assert.match(legacy, /PERFORM kunity\._assert_caller_may_act_for\(p_member_id\)/);
});

await check('a delegating overload is still blocked by the inner guard', async () => {
  // Reality check, measured rather than assumed: request.jwt.claim.sub is a
  // session setting, so it survives into a nested SECURITY DEFINER call. An
  // outer overload with no guard still delegates to the guarded inner
  // function, and the inner guard refuses the cross-member call.
  //
  // That makes the 4-arg overload non-exploitable even unguarded. It is
  // guarded anyway (32c) as defence in depth, and
  // kunity.assert_member_rpcs_are_guarded() checks every overload so this
  // reasoning can never silently stop being true.
  const db = await freshDb();
  await db.exec(`
    create function kunity.probe_legacy(p_member_id uuid) returns jsonb
    language plpgsql security definer set search_path to 'pg_catalog','kunity','pg_temp' as $f$
    begin
      return kunity.probe_withdraw(p_member_id);
    end; $f$;
    grant execute on function kunity.probe_legacy(uuid) to authenticated;
  `);
  await assert.rejects(
    asMember(db, ALICE, `select kunity.probe_legacy('${BOB}') as v`),
    /only act on your own account/,
  );
});

await check('the same overload still works for self-service', async () => {
  const db = await freshDb();
  await db.exec(`
    create function kunity.probe_legacy(p_member_id uuid) returns jsonb
    language plpgsql security definer set search_path to 'pg_catalog','kunity','pg_temp' as $f$
    begin
      return kunity.probe_withdraw(p_member_id);
    end; $f$;
    grant execute on function kunity.probe_legacy(uuid) to authenticated;
  `);
  const r = await asMember(db, ALICE, `select kunity.probe_legacy('${ALICE}') as v`);
  assert.equal(r.rows[0].v.ok, true);
});

console.log('\nMigration 32b only adds a guard line (nothing else changed):');

// Strip SQL comments so the explanatory header is not counted as a statement.
const BODY_SQL = BODIES.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');

await check('each of the three functions gained exactly one guard call', async () => {
  const calls = BODY_SQL.match(/PERFORM kunity\._assert_caller_may_act_for\(p_member_id\);/g) || [];
  assert.equal(calls.length, 3, `expected 3 guard calls, found ${calls.length}`);
});

await check('no other PERFORM was introduced or removed', async () => {
  // 3 guards + 10 pre-existing _money_audit/_money_complete_idempotency calls
  const performs = BODY_SQL.match(/PERFORM kunity\./g) || [];
  const audit = BODY_SQL.match(/PERFORM kunity\._money_audit\(/g) || [];
  const idem = BODY_SQL.match(/PERFORM kunity\._money_complete_idempotency\(/g) || [];
  assert.equal(audit.length, 3, `expected 3 _money_audit calls, found ${audit.length}`);
  assert.equal(idem.length, 3, `expected 3 _money_complete_idempotency calls, found ${idem.length}`);
  assert.equal(performs.length, 3 + audit.length + idem.length);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
