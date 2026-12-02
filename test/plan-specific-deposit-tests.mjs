import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
const read = p => readFileSync(p, 'utf8');
const db = new PGlite();
const org = '11111111-0000-0000-0000-00000000000a';
const m = '22222222-0000-0000-0000-0000000000e1';
const a = '44444444-0000-0000-0000-000000000001';
const b = '44444444-0000-0000-0000-000000000002';
const foreign = '22222222-0000-0000-0000-0000000000e2';
try {
  await db.exec(`CREATE SCHEMA IF NOT EXISTS auth; CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;`);
  await db.exec(read('test/financial-base-schema.sql'));
  await db.exec(read('supabase/migrations/25_activation_fee_is_membership.sql'));
  await db.exec(read('supabase/migrations/39_payment_ledger_recovery.sql'));
  await db.exec(read('supabase/migrations/40_fee_income_provisioning.sql'));
  const migration = read('supabase/migrations/live-2026-11-30/25_plan_specific_deposit_settlement.sql');
  // PGlite's PostgreSQL version formats pg_get_functiondef differently. Prove
  // the production hash guard refuses it, then use the fixture's own hash only
  // in this isolated test to exercise the otherwise identical migration.
  const fixtureHash = (await db.query("SELECT md5(pg_get_functiondef('kunity.process_najiki_webhook_pre_currency_hardening(text,text,numeric,text,text,jsonb,numeric)'::regprocedure)) AS hash")).rows[0].hash;
  if (fixtureHash !== '37d724fea2b97cefa8ec9683b369349f') {
    await assert.rejects(db.exec(migration), /differs from reviewed version/);
    await db.exec('ROLLBACK');
  }
  const fixtureMigration = migration.replace('37d724fea2b97cefa8ec9683b369349f', fixtureHash);
  await db.exec(fixtureMigration);
  await db.exec(fixtureMigration);
  await db.exec(`INSERT INTO kunity.organizations (id,name,code) VALUES ('${org}','SACCO','S');
    INSERT INTO kunity.members (id, organization_id, status, member_number, first_name, last_name) VALUES
      ('${m}','${org}','active','M1','Test','Member'), ('${foreign}','${org}','active','M2','Other','Member');
    INSERT INTO kunity.accounts (id,organization_id,member_id,name,code,account_category,is_active,is_system) VALUES
      ('${a}','${org}','${m}','First','FIRST','liability',true,false),
      ('${b}','${org}','${m}','Second','SECOND','liability',true,false);
    INSERT INTO kunity.savings_products (id,organization_id,name) VALUES
      ('55555555-0000-0000-0000-000000000001','${org}','Weekly'), ('55555555-0000-0000-0000-000000000002','${org}','Monthly');
    INSERT INTO kunity.member_savings (organization_id,member_id,account_id,status,savings_product_id)
      VALUES ('${org}','${m}','${a}','active','55555555-0000-0000-0000-000000000001'), ('${org}','${m}','${b}','active','55555555-0000-0000-0000-000000000002');`);
  const ms = (await db.query('SELECT id, account_id FROM kunity.member_savings WHERE member_id=$1', [m])).rows;
  const second = ms.find(r => r.account_id === b).id;
  await db.query(`INSERT INTO kunity.payment_requests (organization_id,member_id,amount,currency,status,payment_type,internal_reference,direction,provider,idempotency_key,savings_membership_id)
    VALUES ($1,$2,2000,'UGX','pending','deposit','SELECTED','inbound','najiki','key1',$3)`, [org,m,second]);
  const process = (ref) => db.query("SELECT kunity.process_najiki_webhook($1,'success',2000,$2,'deposit','{\"currency\":\"UGX\"}'::jsonb,100) AS r", [ref,m]);
  const result = (await process('SELECTED')).rows[0].r;
  assert.equal(result.member_account_id,b); assert.equal(Number(result.net_amount),1900);
  let balances = (await db.query('SELECT id,cached_balance FROM kunity.accounts WHERE id IN ($1,$2) ORDER BY id', [a,b])).rows;
  assert.equal(Number(balances[0].cached_balance), 0); assert.equal(Number(balances[1].cached_balance),1900);
  await process('SELECTED');
  balances = (await db.query('SELECT id,cached_balance FROM kunity.accounts WHERE id IN ($1,$2) ORDER BY id', [a,b])).rows;
  assert.equal(Number(balances[1].cached_balance),1900);
  await db.query(`INSERT INTO kunity.payment_requests (organization_id,member_id,amount,currency,status,payment_type,internal_reference,direction,provider,idempotency_key,savings_membership_id)
    VALUES ($1,$2,2000,'UGX','pending','deposit','WRONG','inbound','najiki','key2',$3)`, [org,foreign,second]);
  await assert.rejects(process('WRONG'), /Selected savings membership unavailable/);
  assert.equal((await db.query("SELECT status FROM kunity.payment_requests WHERE internal_reference='WRONG'")).rows[0].status,'pending');
  await db.query(`INSERT INTO kunity.payment_requests (organization_id,member_id,amount,currency,status,payment_type,internal_reference,direction,provider,idempotency_key,savings_membership_id)
    VALUES ($1,$2,2000,'UGX','pending','deposit','DELETED','inbound','najiki','key3',$3)`, [org,m,second]);
  await db.query('UPDATE kunity.member_savings SET deleted_at=now() WHERE id=$1', [second]);
  await assert.rejects(process('DELETED'), /Selected savings membership unavailable/);
  assert.equal((await db.query("SELECT status FROM kunity.payment_requests WHERE internal_reference='DELETED'")).rows[0].status,'pending');
  await db.query(`INSERT INTO kunity.payment_requests (organization_id,member_id,amount,currency,status,payment_type,internal_reference,direction,provider,idempotency_key)
    VALUES ($1,$2,2000,'UGX','pending','deposit','LEGACY','inbound','najiki','key4')`, [org,m]);
  const legacy = (await process('LEGACY')).rows[0].r;
  assert.equal(legacy.member_account_id,a);
  const totals = (await db.query('SELECT sum(debit)::numeric d, sum(credit)::numeric c FROM kunity.journal_lines WHERE journal_entry_id=$1', [result.journal_entry_id])).rows[0];
  assert.equal(Number(totals.d),2000); assert.equal(Number(totals.c),2000);
  console.log('PASS: selected and legacy routing, balanced net credit, replay and invalid-plan refusal');
} finally { await db.close(); }
