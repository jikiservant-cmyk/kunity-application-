// The ROOT migration pack must carry the caller guard too.
//
// WHY THIS FILE EXISTS
//
//   There are two migration lineages in this repo:
//
//     supabase/migrations/              rebuilds the database from scratch
//     supabase/migrations/live-2026-11-30/   matches what is running live
//
//   They have diverged (different function bodies, different signatures), and
//   `member_withdraw_atomic`, `member_repay_loan_atomic` and
//   `member_apply_loan_for_product` are defined WITHOUT the caller guard in the
//   root pack's 46/47.
//
//   So anyone who rebuilt from the root pack would get money RPCs that trust
//   `p_member_id` and have no guard at all — while the live database has one.
//   That is a silent, rebuild-only regression: the code looks the same, the
//   ACLs look the same, and nothing else would catch it.
//
//   This test fails if that happens again.
//
// Run: node test/root-pack-caller-guard-tests.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const GUARD = readFileSync(
  new URL('../supabase/migrations/48_money_rpc_caller_guard.sql', import.meta.url),
  'utf8',
);
const WITHDRAW = readFileSync(
  new URL('../supabase/migrations/46_withdrawal_atomic.sql', import.meta.url),
  'utf8',
);
const LOANS = readFileSync(
  new URL('../supabase/migrations/47_loan_lifecycle.sql', import.meta.url),
  'utf8',
);

const ALICE = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';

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
  create table kunity.hits (id serial primary key, member_id uuid);
`;

/** Strip the transaction wrapper so it can run inside a PGlite exec. */
const unwrap = (sql) => sql.replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, '');

async function freshDb() {
  const db = new PGlite();
  await db.exec(FIXTURE);
  await db.exec(unwrap(GUARD));
  // The real migration revokes the helper from request roles. The probe
  // functions below run as those roles, so re-grant for the test only — this
  // models a deployment where the grant is already correct.
  await db.exec(`grant execute on function kunity._assert_caller_may_act_for(uuid) to anon, authenticated, service_role;`);
  await db.exec(`grant execute on function kunity._request_role_claim() to anon, authenticated, service_role;`);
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

// A probe shaped exactly like the real function head: guard first, then work.
const PROBE = `
  create function kunity.probe_money(p_member_id uuid) returns jsonb
  language plpgsql security definer set search_path to 'pg_catalog','kunity','pg_temp' as $f$
  begin
    perform kunity._assert_caller_may_act_for(p_member_id);
    insert into kunity.hits (member_id) values (p_member_id);
    return jsonb_build_object('ok', true);
  end; $f$;
  grant execute on function kunity.probe_money(uuid) to anon, authenticated, service_role;
`;

console.log('Root migration pack: caller guard is present and enforced\n');

console.log('Static: the guard is in every member money RPC body');
await check('46 redefines member_withdraw_atomic with the guard', async () => {
  assert.match(WITHDRAW, /PERFORM kunity\._assert_caller_may_act_for\(p_member_id\);/);
});
await check('47 redefines member_apply_loan_for_product with the guard', async () => {
  // Slice the actual function body rather than "everything before the next
  // function", which included the file's header comment.
  const start = LOANS.indexOf('FUNCTION kunity.member_apply_loan_for_product');
  const end = LOANS.indexOf('FUNCTION kunity.', start + 10);
  assert.ok(start > -1 && end > start, 'could not locate the apply-loan body');
  assert.match(LOANS.slice(start, end), /_assert_caller_may_act_for\(p_member_id\)/);
});
await check('47 redefines member_repay_loan_atomic with the guard', async () => {
  const body = LOANS.slice(LOANS.indexOf('member_repay_loan_atomic'));
  assert.match(body, /_assert_caller_may_act_for\(p_member_id\)/);
});
await check('the guard is the FIRST statement after BEGIN, not buried', async () => {
  const afterBegin = WITHDRAW.split('\nBEGIN\n')[1] || '';
  const firstCode = afterBegin
    .split('\n')
    .filter((l) => l.trim() && !l.trim().startsWith('--'))[0];
  assert.match(firstCode, /_assert_caller_may_act_for/);
});
await check('48 defines the helper and the assertion, and revokes both from request roles', async () => {
  assert.match(GUARD, /CREATE OR REPLACE FUNCTION kunity\._assert_caller_may_act_for/);
  assert.match(GUARD, /CREATE OR REPLACE FUNCTION kunity\._request_role_claim/);
  assert.match(GUARD, /CREATE OR REPLACE FUNCTION kunity\.assert_member_rpcs_are_guarded/);
  assert.match(GUARD, /REVOKE ALL ON FUNCTION kunity\._assert_caller_may_act_for\(uuid\) FROM PUBLIC, anon, authenticated/);
});

console.log('\nBehaviour: the root pack guard actually refuses a cross-member call');
await check('48 defines the helpers before 46 runs (applies cleanly on its own)', async () => {
  const db = new PGlite();
  await db.exec(FIXTURE);
  await db.exec(unwrap(GUARD));
  const r = await db.query(`
    select count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'kunity'
       and p.proname in ('_request_role_claim','_assert_caller_may_act_for','assert_member_rpcs_are_guarded')
  `);
  assert.equal(r.rows[0].n, 3);
  await db.close();
});

await check('a member calling for another member is refused', async () => {
  const db = await freshDb();
  await db.exec(PROBE);
  await assert.rejects(
    asMember(db, ALICE, `select kunity.probe_money('${BOB}')`),
    /You can only act on your own account/,
  );
  await db.close();
});

await check('a member calling for themselves is allowed', async () => {
  const db = await freshDb();
  await db.exec(PROBE);
  const r = await asMember(db, ALICE, `select kunity.probe_money('${ALICE}') as v`);
  assert.equal(r.rows[0].v.ok, true);
  await db.close();
});

await check('an identity-less session (service role, cron) is allowed', async () => {
  const db = await freshDb();
  await db.exec(PROBE);
  const r = await db.query(`select kunity.probe_money('${BOB}') as v`);
  assert.equal(r.rows[0].v.ok, true);
  await db.close();
});

await check('a null uid with an authenticated role claim is refused', async () => {
  const db = await freshDb();
  await db.exec(PROBE);
  await db.exec('begin');
  await db.exec('set local role authenticated');
  await db.query(`select set_config('request.jwt.claim.role', 'authenticated', false)`);
  await assert.rejects(
    db.query(`select kunity.probe_money('${ALICE}')`),
    /requires a signed-in member/,
  );
  await db.exec('rollback');
  await db.close();
});

await check('the assertion names a function that lost its guard', async () => {
  const db = await freshDb();
  // Two functions exist but neither carries the guard -> the assertion must fail.
  await db.exec(`
    create function kunity.member_withdraw_atomic(p_member_id uuid) returns jsonb
    language plpgsql security definer as $f$ begin return '{}'::jsonb; end; $f$;
    create function kunity.member_repay_loan_atomic(p_member_id uuid) returns jsonb
    language plpgsql security definer as $f$ begin return '{}'::jsonb; end; $f$;
    create function kunity.member_apply_loan_for_product(p_member_id uuid) returns jsonb
    language plpgsql security definer as $f$ begin return '{}'::jsonb; end; $f$;
  `);
  await assert.rejects(
    db.query(`select kunity.assert_member_rpcs_are_guarded()`),
    /caller guard missing from/,
  );
  await db.close();
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
