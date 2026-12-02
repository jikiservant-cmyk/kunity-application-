// Isolated SQL: existing plan terms and balances are untouched; no live writes.
import { PGlite } from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const db = new PGlite();
try {
  await db.exec(`CREATE SCHEMA kunity;
    CREATE TABLE kunity.savings_products (id int primary key, deposit_frequency text NOT NULL DEFAULT 'weekly', target_amount numeric NOT NULL DEFAULT 0,
      CONSTRAINT savings_products_deposit_frequency_check CHECK (deposit_frequency = 'weekly'));
    INSERT INTO kunity.savings_products (id,deposit_frequency,target_amount) VALUES (1,'weekly',9000);`);
  const sql = readFileSync('supabase/migrations/live-2026-11-30/22_savings_plan_contributions.sql', 'utf8');
  await db.exec(sql); await db.exec(sql);
  const old = (await db.query('SELECT deposit_frequency,target_amount,contribution_amount FROM kunity.savings_products WHERE id=1')).rows[0];
  assert.deepEqual(old, { deposit_frequency: 'weekly', target_amount: '9000', contribution_amount: null });
  await db.exec("INSERT INTO kunity.savings_products (id, deposit_frequency, contribution_amount) VALUES (2,'weekly',2000), (3,'monthly',10000)");
  await assert.rejects(db.exec("INSERT INTO kunity.savings_products (id, deposit_frequency, contribution_amount) VALUES (4,'yearly',100)"));
  await assert.rejects(db.exec("INSERT INTO kunity.savings_products (id, deposit_frequency, contribution_amount) VALUES (4,'weekly',0)"));
  await assert.rejects(db.exec("INSERT INTO kunity.savings_products (id, deposit_frequency, contribution_amount) VALUES (4,'weekly',2.001)"));
  console.log('PASS: weekly and monthly contribution plans; migration preserves legacy terms and rejects invalid values');
} finally { await db.close(); }
