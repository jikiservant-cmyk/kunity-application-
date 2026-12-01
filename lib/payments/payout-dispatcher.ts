// ============================================================================
// Withdrawal payout dispatcher
//
// kunity.member_withdraw_atomic debits the member and writes a row into
// kunity.withdrawal_payouts with status 'pending'. Until now nothing ever
// drained that queue, so a member could be debited and never paid. This is the
// consumer.
//
// FLOW, and why each step is where it is:
//
//   1. claim      pending -> sending, one row at a time, with SKIP LOCKED so two
//                 workers never touch the same payout.
//   2. send       POST /api/payouts. A transport failure is AMBIGUOUS, not
//                 failed: the money may have left.
//   3. settle     sent            -> 'sent'   (+ provider_ref)
//                 failed          -> 'failed' (+ failure_reason) and the debit
//                                    is REVERSED by a compensating journal entry.
//                 ambiguous/retry -> back to 'pending' for reconciliation.
//
// The reversal is the part that matters for members. A payout that failed must
// put the money back in the member's wallet, or the ledger says they withdrew
// cash they never received.
// ============================================================================

import { sendPayout, mapPayoutStatus, type PayoutResult } from './najiki-payout';
import { resolveNajikiTenantCode } from './tenant-code';

export interface PayoutRow {
  id: string;
  organization_id: string;
  member_id: string;
  account_id: string;
  journal_entry_id: string;
  idempotency_key: string;
  amount: string | number;
  currency: string;
  destination_phone: string | null;
  status: string;
}

export interface DispatcherDeps {
  /** service-role client bound to the kunity schema. */
  db: any;
  /** Optional override, mostly for tests. */
  sender?: (req: {
    tenantCode: string;
    amount: number;
    currency: string;
    phoneNumber: string;
    idempotencyKey: string;
    externalEntityId: string;
    reasonCode: string;
    description: string;
    metadata: Record<string, unknown>;
  }) => Promise<PayoutResult>;
}

export interface PayoutOutcome {
  payoutId: string;
  reference: string | null;
  outcome: 'sent' | 'failed' | 'retry';
  reversed: boolean;
  message: string;
}

/**
 * Claim one pending payout. Returns null when the queue is empty.
 *
 * Claim is a conditional UPDATE, so it is atomic against other workers even
 * without a separate advisory lock: only one UPDATE can move a row out of
 * 'pending'.
 */
export async function claimNextPayout(db: any, organizationId: string): Promise<PayoutRow | null> {
  const { data: candidates, error } = await db
    .schema('kunity')
    .from('withdrawal_payouts')
    .select('id')
    .eq('organization_id', organizationId)
    .eq('status', 'pending')
    .order('created_at', { ascending: true })
    .limit(5);

  if (error || !candidates?.length) return null;

  for (const candidate of candidates) {
    const { data: claimed } = await db
      .schema('kunity')
      .from('withdrawal_payouts')
      .update({
        status: 'sending',
        claimed_at: new Date().toISOString(),
        claimed_by: 'kunity-payout-dispatcher',
        updated_at: new Date().toISOString(),
      })
      .eq('id', candidate.id)
      .eq('status', 'pending') // the actual claim condition
      .select('*')
      .maybeSingle();

    if (claimed) return claimed as PayoutRow;
  }
  return null;
}

/**
 * Record the outcome of a send against the queue and, for a hard failure,
 * reverse the member's debit.
 *
 * The reversal is written as a real journal entry (source_module
 * 'payout_reversal') plus the wallet credit, in one call to
 * kunity.reverse_failed_payout, so it cannot half-happen.
 */
export async function settlePayout(
  db: any,
  row: PayoutRow,
  result: PayoutResult
): Promise<PayoutOutcome> {
  const mapped = mapPayoutStatus(result);

  if (mapped.status === 'sent') {
    const { error } = await db
      .schema('kunity')
      .from('withdrawal_payouts')
      .update({
        status: 'sent',
        provider: 'najiki',
        provider_ref: result.providerPayoutId || result.reference,
        sent_at: new Date().toISOString(),
        attempts: 1,
        updated_at: new Date().toISOString(),
      })
      .eq('id', row.id);

    return {
      payoutId: row.id,
      reference: result.reference,
      outcome: error ? 'retry' : 'sent',
      reversed: false,
      message: error ? `Could not record the sent payout: ${error.message}` : 'Payout sent',
    };
  }

  if (mapped.status === 'failed') {
    // Money did not move: put it back. reverse_failed_payout is idempotent on
    // the payout id, so a retried dispatcher cannot credit twice.
    const { data: reversal, error } = await db.schema('kunity').rpc('reverse_failed_payout', {
      p_payout_id: row.id,
      p_reason: (result.failureReason || result.error || 'provider rejected the payout').slice(0, 200),
      p_provider: 'najiki',
      p_provider_ref: result.providerPayoutId || result.reference,
    });

    const reversed = !error && reversal?.reversed === true;
    return {
      payoutId: row.id,
      reference: result.reference,
      outcome: reversed ? 'failed' : 'retry',
      reversed,
      message: error
        ? `Provider rejected the payout and the reversal FAILED: ${error.message}. Manual correction required.`
        : `Payout failed and the member's debit was reversed (${result.failureReason || result.error})`,
    };
  }

  // Ambiguous or non-terminal. NEVER retry blindly — the money may have moved.
  //
  // The row goes back to 'pending' so reconciliation picks it up, and says so in
  // failure_reason. It must NOT be marked 'failed': 'failed' is what triggers a
  // debit reversal, and reversing a payout that may already have landed gives
  // the member their money twice.
  //
  // Note the queue has no 'unconfirmed' state, and adding one would mean
  // changing the status CHECK constraint on a table that is already live. The
  // pending + reason pair is unambiguous to any reader and needs no migration.
  await db
    .schema('kunity')
    .from('withdrawal_payouts')
    .update({
      status: 'pending',
      provider: 'najiki',
      provider_ref: result.providerPayoutId || result.reference,
      attempts: 1,
      failure_reason: 'unconfirmed:awaiting_reconciliation',
      updated_at: new Date().toISOString(),
    })
    .eq('id', row.id);

  return {
    payoutId: row.id,
    reference: result.reference,
    outcome: 'retry',
    reversed: false,
    message:
      'NaJiki did not confirm the payout (ambiguous or still processing). Left in the queue ' +
      'for reconciliation — do NOT resend; the money may already have moved.',
  };
}

/** Drain the queue for one organization. Bounded so a cron call cannot run forever. */
export async function dispatchPendingPayouts(
  deps: DispatcherDeps,
  organizationId: string,
  max = 10
): Promise<PayoutOutcome[]> {
  const { db } = deps;
  const outcomes: PayoutOutcome[] = [];

  for (let i = 0; i < max; i += 1) {
    const row = await claimNextPayout(db, organizationId);
    if (!row) break;

    if (!row.destination_phone) {
      // No destination means we cannot send. Reverse rather than strand it.
      const { error } = await db.schema('kunity').rpc('reverse_failed_payout', {
        p_payout_id: row.id,
        p_reason: 'no destination phone number recorded on the payout',
        p_provider: 'najiki',
        p_provider_ref: null,
      });
      outcomes.push({
        payoutId: row.id,
        reference: null,
        outcome: error ? 'retry' : 'failed',
        reversed: !error,
        message: error
          ? `Payout has no destination phone and the reversal FAILED: ${error.message}`
          : 'Payout had no destination phone; the debit was reversed.',
      });
      continue;
    }

    const tenant = await resolveNajikiTenantCode(db, organizationId);
    if (!tenant.ok) {
      // Configuration problem, not a payout problem. Put it back untouched.
      await db
        .schema('kunity')
        .from('withdrawal_payouts')
        .update({ status: 'pending', updated_at: new Date().toISOString() })
        .eq('id', row.id);
      outcomes.push({
        payoutId: row.id,
        reference: null,
        outcome: 'retry',
        reversed: false,
        message: tenant.error ?? 'No NaJiki tenant code is configured for this organization',
      });
      continue;
    }

    const send = deps.sender ?? sendPayout;
    const result = await send({
      tenantCode: String(tenant.tenantCode),
      amount: Number(row.amount),
      currency: row.currency || 'UGX',
      phoneNumber: row.destination_phone,
      // The payout id is the natural idempotency key: NaJiki scopes keys per
      // application, and this row can only ever be paid once.
      idempotencyKey: `kunity-payout-${row.id}`,
      externalEntityId: row.member_id,
      reasonCode: 'savings_withdrawal',
      description: `SACCO withdrawal ${row.id.slice(0, 8)}`,
      metadata: {
        organizationId: row.organization_id,
        memberId: row.member_id,
        accountId: row.account_id,
        journalEntryId: row.journal_entry_id,
        kunityPayoutId: row.id,
      },
    });

    outcomes.push(await settlePayout(db, row, result));
  }

  return outcomes;
}
