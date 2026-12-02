// Isolated SQL: verify schema, service-only permissions and idempotent migration.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const db = new PGlite();
try {
  await db.exec('CREATE SCHEMA kunity; CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;');
  const sql = readFileSync('supabase/migrations/live-2026-11-30/21_sacco_sms_dispatch_log.sql', 'utf8');
  await db.exec(sql); await db.exec(sql);
  const result = await db.query(`SELECT relrowsecurity, has_table_privilege('anon','kunity.sms_dispatch_log','SELECT') AS anon_read, has_table_privilege('authenticated','kunity.sms_dispatch_log','INSERT') AS auth_write, has_table_privilege('service_role','kunity.sms_dispatch_log','INSERT') AS service_write FROM pg_class WHERE oid='kunity.sms_dispatch_log'::regclass`);
  assert.deepEqual(result.rows[0], { relrowsecurity: true, anon_read: false, auth_write: false, service_write: true });
  await db.query("INSERT INTO kunity.sms_dispatch_log (tenant_id,phone_number,compiled_message,cost,status,event_code) VALUES ($1,$2,$3,$4,$5,$6)", ['test-tenant','+256700000000','test',50,'queued','DEPOSIT_ALERT']);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM kunity.sms_dispatch_log')).rows[0].n,1);
  console.log('PASS: dispatch log migration re-applies, records queued events, and restricts direct access');
} finally { await db.close(); }
