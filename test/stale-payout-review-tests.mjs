import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const db = new PGlite();
try {
  await db.exec(`
    CREATE SCHEMA kunity;
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE kunity.withdrawal_payouts (
      id uuid PRIMARY KEY, organization_id uuid, member_id uuid, amount numeric,
      currency text, status text, failure_reason text, reversal_entry_id uuid,
      provider_ref text, created_at timestamptz, updated_at timestamptz,
      claimed_at timestamptz, attempts int
    );
  `);
  for (const name of ['18_unreconcilable_payouts.sql', '19_stale_claim_review.sql']) {
    await db.exec(await readFile(new URL(`../supabase/migrations/live-2026-11-30/${name}`, import.meta.url), 'utf8'));
  }
  await db.exec(`
    INSERT INTO kunity.withdrawal_payouts(id,status, failure_reason, claimed_at, updated_at, created_at)
    VALUES ('00000000-0000-0000-0000-000000000001','sending',NULL,now()-interval '16 minutes',now(),now()),
           ('00000000-0000-0000-0000-000000000002','sending',NULL,now()-interval '1 minute',now(),now()),
           ('00000000-0000-0000-0000-000000000003','sending','unconfirmed:awaiting_reconciliation',now()-interval '30 minutes',now(),now()),
           ('00000000-0000-0000-0000-000000000004','sent',NULL,now()-interval '30 minutes',now(),now()),
           ('00000000-0000-0000-0000-000000000005','sending',NULL,NULL,now()-interval '16 minutes',now());
  `);
  await db.exec("UPDATE kunity.withdrawal_payouts SET provider_ref='sent-ref' WHERE id='00000000-0000-0000-0000-000000000004'");
  const view = (await db.query('SELECT payout_id, review_reason FROM kunity.v_payouts_needing_review ORDER BY payout_id')).rows;
  assert.equal(view.length, 3);
  assert.match(view[0].review_reason, /do not resend or reverse/);
  assert.match(view[1].review_reason, /in flight/);
  assert.match(view[2].review_reason, /stale claimed/);
  let health = (await db.query('SELECT kunity.payout_queue_health() AS h')).rows[0].h;
  assert.equal(health.stale_claimed, 2);
  assert.equal(health.needs_review, 3);
  const stale = (await db.query("SELECT status, failure_reason FROM kunity.withdrawal_payouts WHERE id='00000000-0000-0000-0000-000000000001'")).rows[0];
  assert.deepEqual(stale, { status: 'sending', failure_reason: null });
  await db.exec("UPDATE kunity.withdrawal_payouts SET status='sent', provider_ref='late-webhook' WHERE id='00000000-0000-0000-0000-000000000001'");
  health = (await db.query('SELECT kunity.payout_queue_health() AS h')).rows[0].h;
  assert.equal(health.stale_claimed, 1);
  assert.equal(health.needs_review, 2);
  console.log('PASS: stale claims visible without mutation; fresh, terminal and unconfirmed payouts classified correctly; late settlement clears alert');
} finally {
  await db.close();
}
