// Isolated PostgreSQL test for migration 54 (the loan-apply RPC).
// Run: node test/loan-apply-form-rpc-tests.mjs
//
// The whole point of file 54 is that it changes a money-adjacent function
// WITHOUT changing any of its guardrails, while adding the two form fields.
// So this test proves both halves:
//
//   * every guard from migration 47 still rejects what it rejected before
//   * the new fields are stored, and omitting them behaves exactly as before
//
// Uses the base fixture plus the finance primitives 54 depends on
// (_money_claim_idempotency, _money_audit, _money_complete_idempotency,
// _assert_caller_may_act_for). Those live in the live-2026-11-30 pack, which
// partly fails on this fixture (a pre-existing gap), so the two helpers this
// file actually needs are created here as minimal, faithful stand-ins. They are
// NOT the production implementations and are labelled as such.

import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const db = new PGlite();
const org = '11111111-0000-0000-0000-0000000000a1';
const otherOrg = '11111111-0000-0000-0000-0000000000a2';
const member = '22222222-0000-0000-0000-0000000000c1';
const pendingMember = '22222222-0000-0000-0000-0000000000c2';
const product = '55555555-0000-0000-0000-0000000000e1';
const noTerm = '55555555-0000-0000-0000-0000000000e2';

const ran = [];
const step = async (name, fn) => {
  await fn();
  ran.push(name);
  console.log(`  ✅ PASS  ${name}`);
};

try {
  await db.exec(`
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, raw_user_meta_data jsonb DEFAULT '{}'::jsonb, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; CREATE ROLE supabase_auth_admin;
  `);
  await db.exec(readFileSync('test/financial-base-schema.sql', 'utf8'));

  // ---- stand-ins for the finance primitives (see the header note) ----------
  await db.exec(`
    CREATE TABLE IF NOT EXISTS kunity.audit_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid, actor_id uuid, event_type text, entity_type text,
      entity_id uuid, description text, metadata jsonb,
      ip_address inet, user_agent text, created_at timestamptz DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS kunity.money_idempotency_keys (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL, member_id uuid, action text NOT NULL,
      idempotency_key text NOT NULL, result jsonb,
      created_at timestamptz DEFAULT now(),
      UNIQUE (organization_id, member_id, action, idempotency_key)
    );
    -- The caller guard is a no-op here: this test runs as the database owner,
    -- not as an authenticated member, so the production check (which inspects
    -- the JWT claim) would refuse every call. Guard behaviour is covered by
    -- money-rpc-caller-guard-tests.mjs, not duplicated here.
    CREATE OR REPLACE FUNCTION kunity._assert_caller_may_act_for(uuid)
    RETURNS void LANGUAGE plpgsql AS $$ BEGIN RETURN; END $$;
  `);

  // The two idempotency helpers, faithful to their documented contract:
  // claim returns a stored result on replay, complete stores it.
  await db.exec(`
    CREATE OR REPLACE FUNCTION kunity._money_claim_idempotency(
      p_org uuid, p_member uuid, p_action text, p_key text
    ) RETURNS jsonb LANGUAGE plpgsql AS $$
    DECLARE v_result jsonb;
    BEGIN
      SELECT result INTO v_result FROM kunity.money_idempotency_keys
      WHERE organization_id=p_org AND member_id=p_member AND action=p_action AND idempotency_key=p_key;
      IF FOUND THEN RETURN v_result; END IF;
      INSERT INTO kunity.money_idempotency_keys (organization_id, member_id, action, idempotency_key)
      VALUES (p_org, p_member, p_action, p_key);
      RETURN NULL;
    END $$;

    CREATE OR REPLACE FUNCTION kunity._money_complete_idempotency(
      p_org uuid, p_action text, p_key text, p_result jsonb
    ) RETURNS void LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE kunity.money_idempotency_keys SET result=p_result
      WHERE organization_id=p_org AND action=p_action AND idempotency_key=p_key;
    END $$;

    CREATE OR REPLACE FUNCTION kunity._money_audit(
      p_org uuid, p_actor uuid, p_event text, p_entity_type text, p_entity_id uuid,
      p_description text, p_meta jsonb, p_ip inet DEFAULT NULL, p_ua text DEFAULT NULL
    ) RETURNS void LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO kunity.audit_events (organization_id, actor_id, event_type, entity_type, entity_id, description, metadata)
      VALUES (p_org, p_actor, p_event, p_entity_type, p_entity_id, p_description, p_meta);
    END $$;
  `);

  // The "a product must have a repayment term" guard is a BEFORE INSERT trigger
  // (live pack file 20), NOT part of the RPC. It is installed here so the test
  // exercises the same rule production does.
  await db.exec(readFileSync('supabase/migrations/live-2026-11-30/20_require_loan_product_term.sql', 'utf8'));

  // ---- apply files 52, 53 and 54 ----------------------------------------
  await db.exec(readFileSync('supabase/migrations/52_loan_status_rejected.sql', 'utf8'));
  await db.exec(readFileSync('supabase/migrations/53_loan_application_form_fields.sql', 'utf8'));
  await db.exec(readFileSync('supabase/migrations/54_loan_apply_form_fields.sql', 'utf8'));

  await db.exec(`
    INSERT INTO kunity.organizations (id,name,code) VALUES
      ('${org}','Test SACCO','TST'),
      ('${otherOrg}','Other SACCO','OTH');
    INSERT INTO kunity.members (id,organization_id,member_number,first_name,last_name,status,phone) VALUES
      ('${member}','${org}','M1','Test','Member','active','0771000001'),
      ('${pendingMember}','${org}','M2','Pending','Member','pending','0771000002');
    INSERT INTO kunity.loan_products (id,organization_id,name,interest_rate,min_principal,max_principal,term_months,is_active) VALUES
      ('${product}','${org}','Valid',10,100,1000,6,true),
      ('${noTerm}','${org}','Missing term',10,100,1000,NULL,true);
  `);

  // -----------------------------------------------------------------------
  console.log('\n-- exactly one callable overload --');
  // -----------------------------------------------------------------------
  await step('only the 7-argument form is callable', async () => {
    const r = await db.query(`
      SELECT pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='kunity' AND p.proname='member_apply_loan_for_product'
    `);
    assert.equal(r.rows.length, 1, `expected 1 overload, got ${r.rows.length}`);
    assert.match(r.rows[0].args, /p_purpose/);
    assert.match(r.rows[0].args, /p_source_of_repayment/);
  });

  await step('the function is still service_role-only', async () => {
    const r = await db.query(`
      SELECT has_function_privilege('anon','kunity.member_apply_loan_for_product(uuid,uuid,uuid,numeric,text,text,text)','EXECUTE') AS anon_can,
             has_function_privilege('authenticated','kunity.member_apply_loan_for_product(uuid,uuid,uuid,numeric,text,text,text)','EXECUTE') AS auth_can
    `);
    assert.equal(r.rows[0].anon_can, false);
    assert.equal(r.rows[0].auth_can, false);
  });

  // -----------------------------------------------------------------------
  console.log('\n-- every migration-47 guardrail still holds --');
  // -----------------------------------------------------------------------
  await step('an idempotency key is still mandatory', async () => {
    await assert.rejects(
      db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,500)`, [member, org, product]),
      /idempotency key is required/i
    );
  });

  await step('a non-positive amount is still refused', async () => {
    for (const bad of [0, -1]) {
      await assert.rejects(
        db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,$4,'k-neg')`, [member, org, product, bad]),
        /greater than zero/i
      );
    }
  });

  await step('more than 2 decimal places is still refused', async () => {
    await assert.rejects(
      db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,500.555,'k-dp')`, [member, org, product]),
      /2 decimal places/i
    );
  });

  await step('a below-minimum amount is still refused', async () => {
    await assert.rejects(
      db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,99,'k-min')`, [member, org, product]),
      /at least/i
    );
  });

  await step('an above-maximum amount is still refused', async () => {
    await assert.rejects(
      db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,1001,'k-max')`, [member, org, product]),
      /at most/i
    );
  });

  await step('a product with no term is still refused', async () => {
    await assert.rejects(
      db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,500,'k-noterm')`, [member, org, noTerm]),
      /no valid repayment term/i
    );
  });

  await step('a non-active member is still refused', async () => {
    await assert.rejects(
      db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,500,'k-pending')`, [pendingMember, org, product]),
      /not active/i
    );
  });

  await step('a member of another organization is still refused', async () => {
    await assert.rejects(
      db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,500,'k-ctor')`, [member, otherOrg, product]),
      /not found in this organization/i
    );
  });

  await step('nothing was written by any failed attempt', async () => {
    const r = await db.query(`SELECT count(*)::int AS n FROM kunity.loans`);
    assert.equal(r.rows[0].n, 0, 'a refused application must not leave a loan row');
  });

  // -----------------------------------------------------------------------
  console.log('\n-- the OLD call shape still works (backward compatibility) --');
  // -----------------------------------------------------------------------
  await step('calling with 5 arguments (no form fields) succeeds', async () => {
    const r = await db.query(
      `SELECT kunity.member_apply_loan_for_product($1,$2,$3,500,'k-legacy') AS r`,
      [member, org, product]
    );
    assert.equal(r.rows[0].r.success, true);
  });

  let legacyLoanId;
  await step('the legacy application stores NULL form fields, not empty strings', async () => {
    const r = await db.query(
      `SELECT id::text AS id, purpose, source_of_repayment, amount_requested, loan_number FROM kunity.loans ORDER BY created_at DESC LIMIT 1`
    );
    legacyLoanId = r.rows[0].id;
    assert.equal(r.rows[0].purpose, null);
    assert.equal(r.rows[0].source_of_repayment, null);
    assert.equal(Number(r.rows[0].amount_requested), 500);
    assert.match(r.rows[0].loan_number, /^LN-[0-9A-F]{4}-[0-9A-F]{8}$/);
  });

  await step('a second open loan is still refused', async () => {
    await assert.rejects(
      db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,500,'k-second')`, [member, org, product]),
      /open loan application|in progress/i
    );
  });

  // -----------------------------------------------------------------------
  console.log('\n-- the new call shape --');
  // -----------------------------------------------------------------------
  await step('a rejected loan frees the slot (this was impossible before file 52)', async () => {
    await db.query(`UPDATE kunity.loans SET status='rejected' WHERE id=$1`, [legacyLoanId]);
    const r = await db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,700,'k-withform',$4,$5) AS r`,
      [member, org, product, 'School fees', 'Salary']);
    assert.equal(r.rows[0].r.success, true);
  });

  await step('purpose and source of repayment are stored', async () => {
    const r = await db.query(`SELECT purpose, source_of_repayment FROM kunity.loans WHERE status='pending' LIMIT 1`);
    assert.equal(r.rows[0].purpose, 'School fees');
    assert.equal(r.rows[0].source_of_repayment, 'Salary');
  });

  await step('whitespace-only form fields become NULL, not a blank string', async () => {
    await db.query(`UPDATE kunity.loans SET status='rejected' WHERE status='pending'`);
    await db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,500,'k-blank',$4,$5)`,
      [member, org, product, '   ', '  ']);
    const r = await db.query(`SELECT purpose, source_of_repayment FROM kunity.loans WHERE status='pending'`);
    assert.equal(r.rows[0].purpose, null);
    assert.equal(r.rows[0].source_of_repayment, null);
  });

  await step('an approved amount below the request does not disturb amount_requested', async () => {
    // The approval transition itself (admin_approve_loan) lives in file 47 and
    // has its own test; it is not loaded here. What this asserts is the COLUMN
    // contract file 53 introduces: principal may be revised down on approval,
    // and amount_requested must not follow it.
    const before = await db.query(`SELECT id::text AS id, amount_requested FROM kunity.loans WHERE status='pending'`);
    const loanId = before.rows[0].id;
    await db.query(`UPDATE kunity.loans SET status='approved' WHERE id=$1`, [loanId]);
    await db.query(`UPDATE kunity.loans SET principal=300 WHERE id=$1`, [loanId]);
    const r = await db.query(`SELECT principal, amount_requested FROM kunity.loans WHERE id=$1`, [loanId]);
    assert.equal(Number(r.rows[0].principal), 300);
    assert.equal(Number(r.rows[0].amount_requested), 500);
  });

  // -----------------------------------------------------------------------
  console.log('\n-- replay protection is unchanged --');
  // -----------------------------------------------------------------------
  await step('replaying the same idempotency key returns the stored result, not a new loan', async () => {
    const before = await db.query(`SELECT count(*)::int AS n FROM kunity.loans`);
    await db.query(`UPDATE kunity.loans SET status='rejected' WHERE status IN ('pending','approved')`);
    const first = await db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,500,'k-replay') AS r`, [member, org, product]);
    const firstId = first.rows[0].r.loan_id;
    const second = await db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,500,'k-replay') AS r`, [member, org, product]);
    assert.equal(second.rows[0].r.loan_id, firstId, 'the replay must return the same loan');
    const after = await db.query(`SELECT count(*)::int AS n FROM kunity.loans`);
    assert.equal(after.rows[0].n, before.rows[0].n + 1, 'exactly one loan created');
  });

  // -----------------------------------------------------------------------
  console.log('\n-- rollback --');
  // -----------------------------------------------------------------------
  await step('the 54 rollback restores the 5-argument form', async () => {
    await db.exec(readFileSync('supabase/rollbacks/54_loan_apply_form_fields.down.sql', 'utf8'));
    const r = await db.query(`
      SELECT pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='kunity' AND p.proname='member_apply_loan_for_product'
    `);
    assert.equal(r.rows.length, 1);
    assert.doesNotMatch(r.rows[0].args, /p_purpose/);
  });

  await step('after rollback the old call shape still works and a loan is created', async () => {
    await db.query(`UPDATE kunity.loans SET status='rejected' WHERE status IN ('pending','approved')`);
    const r = await db.query(`SELECT kunity.member_apply_loan_for_product($1,$2,$3,500,'k-after-rb') AS r`, [member, org, product]);
    assert.equal(r.rows[0].r.success, true);
  });

  await step('after rollback the form fields captured earlier survive (53 owns them, not 54)', async () => {
    const r = await db.query(`SELECT count(*)::int AS n FROM kunity.loans WHERE purpose IS NOT NULL`);
    assert.ok(r.rows[0].n > 0);
  });

  console.log(`\n${ran.length} checks passed`);
  console.log('PASS: loan apply RPC — every guardrail intact, form fields stored, one overload, clean rollback');
} catch (err) {
  console.error('\n❌ FAILED');
  console.error(err);
  process.exit(1);
}
