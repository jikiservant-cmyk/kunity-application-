import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
const db = new PGlite();
try {
  await db.exec(`CREATE SCHEMA kunity;
    CREATE TABLE kunity.organizations(id uuid PRIMARY KEY);
    CREATE TABLE public.tenants(id text PRIMARY KEY);
    CREATE TABLE public.sms_templates(tenant_id text NOT NULL REFERENCES public.tenants(id), event_code text NOT NULL, body text NOT NULL, is_active boolean NOT NULL, UNIQUE(tenant_id,event_code));`);
  const sql = readFileSync('supabase/migrations/live-2026-11-30/24_sacco_sms_default_provisioning.sql', 'utf8');
  await db.exec(sql); await db.exec(sql);
  const a = '11111111-1111-4111-8111-111111111111';
  const b = '22222222-2222-4222-8222-222222222222';
  await db.exec(`INSERT INTO kunity.organizations VALUES ('${a}'); INSERT INTO public.tenants VALUES ('${a}');`);
  await db.exec(`INSERT INTO public.tenants VALUES ('${b}');
    INSERT INTO public.sms_templates VALUES ('${b}', 'DEPOSIT_ALERT', 'Custom', false);
    INSERT INTO kunity.organizations VALUES ('${b}');
    INSERT INTO public.tenants VALUES ('other-app');`);
  for (const id of [a, b]) {
    const r = await db.query('SELECT event_code,body,is_active FROM public.sms_templates WHERE tenant_id=$1', [id]);
    assert.equal(r.rows.length, 14);
    assert.equal(r.rows.find(x => x.event_code === 'SAVINGS_REMINDER').is_active, false);
  }
  const custom = (await db.query("SELECT body,is_active FROM public.sms_templates WHERE tenant_id=$1 AND event_code='DEPOSIT_ALERT'", [b])).rows[0];
  assert.deepEqual(custom, { body: 'Custom', is_active: false });
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.sms_templates WHERE tenant_id='other-app'")).rows[0].n, 0);
  await db.query('SELECT kunity.provision_sacco_sms_defaults($1)', [b]);
  assert.deepEqual((await db.query("SELECT body,is_active FROM public.sms_templates WHERE tenant_id=$1 AND event_code='DEPOSIT_ALERT'", [b])).rows[0], custom);
  console.log('PASS: defaults provisioned in either insert order; custom templates and other tenants untouched; savings off');
} finally { await db.close(); }
