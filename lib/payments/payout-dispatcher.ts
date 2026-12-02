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

import { sendPayout, fetchPayoutStatus, mapPayoutStatus, type PayoutResult } from './najiki-payout';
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
  /** Optional override for the reconciliation read, mostly for tests. */
  statusFetcher?: (reference: string) => Promise<PayoutResult>;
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
  outcome: 'sent' | 'failed' | 'retry' | 'needs_review';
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
    // attempts is read here so the claim can increment it: it is the only
    // durable evidence that we tried, and it is what lets a human tell "never
    // attempted" from "attempted N times and never resolved".
    .select('id, attempts')
    .eq('organization_id', organizationId)
    .eq('status', 'pending')
    .order('created_at', { ascending: true })
    .limit(25);

  if (error || !candidates?.length) return null;

  // A row left behind by an ambiguous send MUST NOT be claimed again: the
  // previous request may have paid the member, and a second send pays them
  // twice. Two independent guards stop that:
  //   • settlePayout parks such a row in status 'sending', not 'pending', and
  //     'sending' is not claimable;
  //   • the claim UPDATE additionally requires failure_reason IS NULL.
  // The second guard matters because NaJiki can also report a replay while the
  // row is still 'pending', and because fetch-then-update is not atomic across
  // the candidate filter.

  for (const candidate of candidates) {
    const { data: claimed } = await db
      .schema('kunity')
      .from('withdrawal_payouts')
      .update({
        status: 'sending',
        claimed_at: new Date().toISOString(),
        claimed_by: 'kunity-payout-dispatcher',
        // Older rows have no attempts value; treat that as 0 so the first
        // claim reads 1 without needing a data migration.
        attempts: Number((candidate as any).attempts ?? 0) + 1,
        updated_at: new Date().toISOString(),
      })
      .eq('id', candidate.id)
      .eq('status', 'pending') // the actual claim condition
      // Belt-and-braces for the guard below: even a row parked in 'pending'
      // with a reconciliation marker is never claimable. Written as a plain
      // column filter rather than .or(), because the marker contains a colon
      // and PostgREST's `or=(...)` grammar treats that as a delimiter.
      .is('failure_reason', null)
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
        updated_at: new Date().toISOString(),
      })
      .eq('id', row.id);

    if (error) {
      // NaJiki has ALREADY PAID. Only the bookkeeping failed.
      //
      // Returning 'retry' here was wrong: 'retry' tells the caller to try again,
      // and trying again on a payout that already left the building is how a
      // member gets paid twice. The send cannot be undone, so the money side of
      // this row is 'sent' whether or not the row says so.
      //
      // Park the row where it is visibly wrong and cannot be re-claimed, and
      // escalate. 'sent' would be a lie if the write half-applied, and 'pending'
      // would let the dispatcher re-send it.
      await db
        .schema('kunity')
        .from('withdrawal_payouts')
        .update({
          status: 'sending',
          failure_reason: 'unrecorded:provider_paid_write_failed',
          ...(result.providerPayoutId || result.reference
            ? { provider_ref: result.providerPayoutId || result.reference }
            : {}),
          updated_at: new Date().toISOString(),
        })
        .eq('id', row.id);

      return {
        payoutId: row.id,
        reference: result.reference,
        outcome: 'needs_review',
        reversed: false,
        message:
          `The provider PAID this payout but the record could not be written (${error.message}). ` +
          'It must NOT be re-sent. Correct the row by hand against the provider reference.',
      };
    }

    return {
      payoutId: row.id,
      reference: result.reference,
      outcome: 'sent',
      reversed: false,
      message: 'Payout sent',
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
      // p_confirm_not_sent lets the reversal touch a row that is currently
      // 'sending' (it would otherwise raise, stranding the member's money).
      //
      // It is only honest here because mapPayoutStatus returns 'failed' for
      // exactly one input: result.ambiguous === false AND result.ok === false
      // AND result.status === 'failed'. Every ambiguous, unknown, pending or
      // transport-failure result maps to 'pending'/needsReconciliation and is
      // parked instead. So reaching this line does mean NaJiki gave a hard
      // failure verdict and there is no transfer in the air.
      //
      // Keep it that way: if mapPayoutStatus ever starts mapping an ambiguous
      // result to 'failed', this flag hands the member their money back for a
      // payout that has already left, and they are paid twice.
      p_confirm_not_sent: true,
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
  // The row stays in 'sending' (NOT 'pending') with
  // failure_reason = 'unconfirmed:awaiting_reconciliation', and reconciliation
  // polls NaJiki for the truth. 'sending' is also what keeps it out of
  // claimNextPayout, which requires status 'pending' AND a null failure_reason —
  // so the dispatcher cannot pick it up and send the money a second time.
  //
  // It must NOT be marked 'failed': 'failed' is what triggers a debit reversal,
  // and reversing a payout that may already have landed gives the member their
  // money twice.
  //
  // Note the queue has no 'unconfirmed' state, and adding one would mean
  // changing the status CHECK constraint on a table that is already live. The
  // sending + reason pair is unambiguous to any reader and needs no migration.
  // 'pending' is the claimable state, so
  // putting an ambiguous payout back there means the very next worker run picks
  // it up and sends it again. 'sending' is not claimable, so the row parks until
  // reconciliation resolves it against NaJiki.
  await db
    .schema('kunity')
    .from('withdrawal_payouts')
    .update({
      status: 'sending',
      provider: 'najiki',
      // NEVER overwrite a reference we already hold with null. A retry that
      // fails before reaching the provider would otherwise erase the only key
      // that can reconcile the original attempt.
      ...(result.providerPayoutId || result.reference
        ? { provider_ref: result.providerPayoutId || result.reference }
        : {}),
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
        // Nothing was ever sent: the row had no destination to send to. Safe.
        p_confirm_not_sent: true,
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

/**
 * How long a payout may sit unconfirmed before it is polled.
 *
 * A payout is reconciled out of order by a timer rather than immediately,
 * because the money really can still be in flight; polling immediately mostly
 * returns "processing" and burns NaJiki's status rate limit.
 */
export const RECONCILE_AFTER_MS = 2 * 60 * 1000;

/**
 * Resolve payouts whose send outcome was unknown.
 *
 * This is the other half of the ambiguity policy. Leaving an unconfirmed payout
 * unclaimed prevents a double payment, but on its own it means the member is
 * debited and never paid, with nothing that ever notices. This polls NaJiki and
 * drives the row to a terminal state:
 *
 *   success -> 'sent'    (nothing to reverse; the money left)
 *   failed  -> 'failed'  (reverse the member's debit, exactly once)
 *   anything else        -> leave parked, try again next run
 *
 * The reversal is the safe direction: it runs only on an explicit NaJiki
 * `failed`, never on a timeout.
 */
export async function reconcileUnconfirmedPayouts(
  deps: DispatcherDeps,
  organizationId: string,
  max = 10,
  olderThanMs = RECONCILE_AFTER_MS
): Promise<PayoutOutcome[]> {
  const { db } = deps;
  const statusFetcher = deps.statusFetcher ?? fetchPayoutStatus;
  const outcomes: PayoutOutcome[] = [];

  const { data: rows, error } = await db
    .schema('kunity')
    .from('withdrawal_payouts')
    .select('*')
    .eq('organization_id', organizationId)
    .eq('status', 'sending')
    .eq('failure_reason', 'unconfirmed:awaiting_reconciliation')
    .order('updated_at', { ascending: true })
    .limit(max);

  if (error || !rows?.length) return outcomes;

  const cutoff = Date.now() - olderThanMs;

  for (const row of rows as PayoutRow[]) {
    const updatedAt = (row as any).updated_at ? Date.parse((row as any).updated_at) : 0;
    if (Number.isFinite(updatedAt) && updatedAt > cutoff) {
      outcomes.push({
        payoutId: row.id,
        reference: (row as any).provider_ref ?? null,
        outcome: 'retry',
        reversed: false,
        message: 'Too recent to poll; leaving it in flight.',
      });
      continue;
    }

    // Reconciliation needs NaJiki's reference, not our idempotency key.
    const reference = (row as any).provider_ref;

    if (!reference) {
      // ---- THE UNRECONCILABLE PAYOUT -------------------------------------
      //
      // This row was claimed and its send returned no reference at all: a
      // network drop, a proxy 502, a DNS failure. NaJiki may or may not have
      // paid the member, and without a reference there is nothing to ask about.
      //
      // Before this branch, the row returned 'retry' forever. That was the worst
      // possible outcome for real money:
      //
      //   * the queue kept it in 'sending' with a reconciliation marker, which
      //     is exactly the shape the dispatcher produces for a payout that is
      //     genuinely still in flight;
      //   * nothing counted it, because attempts was never incremented and
      //     payout_queue_health does not expose an "unreconcilable" figure;
      //   * an operator reading the queue could not tell it apart from a payout
      //     that was about to resolve itself;
      //   * and it was retried every single run, forever, without ever changing
      //     state. A member could be debited and unpaid indefinitely with the
      //     system reporting "will poll again".
      //
      // It is now escalated once, visibly, and then left alone. Escalation does
      // NOT reverse the debit: the money may already have left, and reversing a
      // payout that landed pays the member twice. A human must check the member's
      // phone and NaJiki's record, then reverse deliberately.
      await db
        .schema('kunity')
        .from('withdrawal_payouts')
        .update({
          failure_reason: 'unreconcilable:no_provider_reference',
          updated_at: new Date().toISOString(),
        })
        .eq('id', row.id);

      outcomes.push({
        payoutId: row.id,
        reference: null,
        outcome: 'needs_review',
        reversed: false,
        message:
          'No provider reference was recorded, so this payout cannot be reconciled automatically. ' +
          'The debit was NOT reversed because the money may already have reached the member. ' +
          'Manual verification required.',
      });
      continue;
    }

    const state = await statusFetcher(reference);

    if (state.status === 'success') {
      await db
        .schema('kunity')
        .from('withdrawal_payouts')
        .update({
          status: 'sent',
          provider_ref: state.providerPayoutId || reference,
          sent_at: new Date().toISOString(),
          failure_reason: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', row.id);

      outcomes.push({
        payoutId: row.id,
        reference: state.reference,
        outcome: 'sent',
        reversed: false,
        message: 'Reconciled: NaJiki confirmed the payout succeeded.',
      });
      continue;
    }

    if (state.status === 'failed') {
      const { error: revErr, data: reversal } = await db.schema('kunity').rpc('reverse_failed_payout', {
        p_payout_id: row.id,
        p_reason: (state.failureReason || 'NaJiki reports the payout failed').slice(0, 200),
        p_provider: 'najiki',
        p_provider_ref: state.providerPayoutId || reference,
        // Reconciliation asked NaJiki directly and got a hard failure verdict
        // (state.status === 'failed' is checked immediately above), so nothing
        // was sent. Never hoist this call out of that branch.
        p_confirm_not_sent: true,
      });
      const reversed = !revErr && reversal?.reversed === true;

      outcomes.push({
        payoutId: row.id,
        reference: state.reference,
        outcome: reversed ? 'failed' : 'retry',
        reversed,
        message: reversed
          ? `Reconciled: payout failed, member's debit reversed (${state.failureReason || 'no reason given'})`
          : `Reconciled as failed but the reversal FAILED: ${revErr?.message ?? 'unknown'}. Manual correction required.`,
      });
      continue;
    }

    // Still pending/processing, or NaJiki could not be reached. Park it again.
    outcomes.push({
      payoutId: row.id,
      reference: state.reference,
      outcome: 'retry',
      reversed: false,
      message: `Still unconfirmed (${state.status}${state.error ? `: ${state.error}` : ''}); will poll again.`,
    });
  }

  return outcomes;
}
