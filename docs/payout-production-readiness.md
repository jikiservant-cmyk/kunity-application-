# Payout rollout and operations checklist

Do not enable real-money withdrawals merely because tests pass. Complete this checklist in a staging environment and have an operator sign off before production.

## Deploy safely

1. Back up the database and verify a restore to an isolated environment. Confirm the existing live payout view and health function match migration 18 before applying `supabase/migrations/live-2026-11-30/19_stale_claim_review.sql`. The migration changes the review view and health function; it does not change or resend payouts. Review its dependencies and grants before production deployment.
2. Deploy the application changes from this branch. The migration and application code are separate deployments; neither is live simply because it exists in this repository.
3. Configure and verify the scheduler using `QSTASH_SETUP.md`: deploy signing keys and transition mode first; create one five-minute schedule; confirm signed deliveries against the actual production URL before disabling any existing scheduler. Verify retry behavior and alert independently if scheduled ticks stop arriving. A cron cannot alert on its own absence.
4. Configure `OPS_ALERT_WEBHOOK` to an HTTPS destination watched by an on-call person. Confirm a test alert actually arrives; logs alone are not a paging system. Configure separate monitoring for failed webhook deliveries, missing scheduled ticks, and failed or partial cron runs.
5. Exercise a small, authorized staging withdrawal and provider webhook, including ambiguous responses, worker interruption, and provider failure. Check the journal, queue, recipient result and idempotency. Confirm that no retry or refund occurs when the provider outcome is unknown.
6. Review provider limits, access controls, secrets, reconciliation, backups, alert routing, on-call ownership, incident response and regulatory requirements. Obtain independent security and financial review.

## Stale claimed payout

A `sending` payout with no failure marker older than 15 minutes appears in `kunity.v_payouts_needing_review` and in the `stale_claimed` health count. This can be a process interruption before or after the provider received the request; its outcome is **unknown**. Detection requires the migration, deployed app and a functioning scheduler/alert destination.

Do not resend or reverse based on elapsed time. Check the provider using the payout ID/idempotency key and any available reference, and verify the member's outcome. Follow an authorized manual reconciliation procedure only after obtaining reliable evidence. A late successful webhook can clear the review state normally. Document the decision and preserve an audit trail.

Alerting is best effort, not durable: if the application and its database are simultaneously unavailable, a row marker or webhook may not be recorded. Monitor infrastructure and missed ticks independently and inspect payout state after recovery.
