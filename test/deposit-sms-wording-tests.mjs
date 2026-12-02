import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
const db = new PGlite();
try {
  await db.exec(`CREATE SCHEMA kunity;
    CREATE TABLE kunity.organizations(id uuid PRIMARY KEY);
    CREATE TABLE public.sms_templates(tenant_id text, event_code text, body text, is_active boolean, updated_at timestamptz);
    INSERT INTO kunity.organizations VALUES ('11111111-1111-4111-8111-111111111111'), ('22222222-2222-4222-8222-222222222222');
    INSERT INTO public.sms_templates VALUES
      ('11111111-1111-4111-8111-111111111111', 'DEPOSIT_ALERT', 'Dear {{first_name}}, your savings deposit of UGX {{amount}} has been credited to your SACCO account. Ref: {{tx_ref}}.', false, now()),
      ('22222222-2222-4222-8222-222222222222', 'DEPOSIT_ALERT', 'My custom deposit message', true, now()),
      ('other-app', 'DEPOSIT_ALERT', 'Dear {{first_name}}, your savings deposit of UGX {{amount}} has been credited to your SACCO account. Ref: {{tx_ref}}.', true, now());`);
  await db.exec(readFileSync('supabase/migrations/live-2026-11-30/23_deposit_sms_wording.sql', 'utf8'));
  const rows = (await db.query('SELECT tenant_id, body, is_active FROM public.sms_templates ORDER BY tenant_id')).rows;
  assert.equal(rows[0].body, 'UGX {{amount}} has been deposited into your SACCO account. Transaction ID: {{tx_ref}}.');
  assert.equal(rows[0].is_active, false);
  assert.equal(rows[1].body, 'My custom deposit message');
  assert.match(rows[2].body, /^Dear/);
  console.log('PASS: deposit wording updates only unchanged Kunity defaults and preserves custom templates and enabled state');
} finally { await db.close(); }
