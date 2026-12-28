// ============================================================================
// Withdrawal payout dispatcher
//
// kunity.member_withdraw_atomic debits the member and writes a row into
// kunity.withdrawal_payouts with status 'pending'. This is the consumer.
//
// TWO CALLERS, and why both exist:
//
//   1. /api/member/transactions — immediately after it creates a payout, it
//      drains that ONE payout (targeted by id). Live evidence forced this: no
//      scheduler was ever wired to /api/cron/tick or /api/cron/payouts, so a
//      real UGX 2,500 withdrawal sat 'pending' with attempts = 0 and the money
//      never moved. Settlement must not depend on an operator remembering to
//      configure cron.
//   2. /api/cron/payouts and /api/cron/tick — the backlog drain for rows left
//      behind by an inline failure, an ambiguous send, or the withdrawal route
//      timing out. Still the right way to run this at scale.
//
// Both paths are safe together because the claim is a conditional UPDATE on
// (status = 'pending', attempts = the value just read) and the provider send
// carries an idempotency key derived from the payout id.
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
//                 ambiguous       -> stays 'sending' for reconciliation.
//
// The reversal is the part that matters for members. A payout that failed must
// put the money back in the member's wallet, or the ledger says they withdrew
// cash they never received.
// ============================================================================

import { sendPayout, fetchPayoutStatus, mapPayoutStatus, type PayoutResult } from './najiki-payout';
import { resolveNajikiTenantCode } from './tenant-code';
import { raiseAlert } from '../ops-alerts';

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
  /**
   * The second argument is the SACCO the payout belongs to, so a provisioned
   * SACCO's status is read with ITS key. It is optional in the type so existing
   * test doubles written as `async () => ({...})` keep type-checking.
   */
  statusFetcher?: (reference: string, organizationId?: string) => Promise<PayoutResult>;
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

/** Unique ownership token for a send or reconciliation lease. */
function newClaimToken(kind: 'payout' | 'reconcile'): string {
  const random = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${kind}-${random}`;
}

/**
 * Claim one pending payout. Returns null when the queue is empty.
 *
 * Claim is a conditional UPDATE, so it is atomic against other workers even
 * without a separate advisory lock: only one UPDATE can move a row out of
 * 'pending'.
 */
export async function claimNextPayout(
  db: any,
  organizationId: string,
  payoutId?: string
): Promise<PayoutRow | null> {
  let candidatesQuery = db
    .schema('kunity')
    .from('withdrawal_payouts')
    // attempts is read here so the claim can increment it: it is the only
    // durable evidence that we tried, and it is what lets a human tell "never
    // attempted" from "attempted N times and never resolved".
    .select('id, attempts')
    .eq('organization_id', organizationId)
    .eq('status', 'pending');

  // Targeted claim: the member-facing withdrawal path drains the payout it just
  // created rather than whatever happens to be oldest. Without this, one stuck
  // row at the head of the queue would starve every later withdrawal.
  if (payoutId) candidatesQuery = candidatesQuery.eq('id', payoutId);

  const { data: candidates, error } = await candidatesQuery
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
        claimed_by: newClaimToken('payout'),
        // Older rows have no attempts value; treat that as 0 so the first
        // claim reads 1 without needing a data migration.
        attempts: Number((candidate as any).attempts ?? 0) + 1,
        updated_at: new Date().toISOString(),
      })
      .eq('id', candidate.id)
      .eq('status', 'pending') // the actual claim condition
      // A stale candidate must not reset a count after another claim returned
      // the row to pending (for example, because tenant config was missing).
      .eq('attempts', Number((candidate as any).attempts ?? 0))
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
    const providerRef = result.providerPayoutId || result.reference || (row as any).provider_ref || null;
    const sentAt = new Date().toISOString();
    // A late send response must not overwrite a webhook settlement or a newer
    // worker's claim. The original claim is part of the atomic write predicate.
    const { data: settled, error } = await withPreviousClaim(
      db
        .schema('kunity')
        .from('withdrawal_payouts')
        .update({
          status: 'sent',
          provider: 'najiki',
          provider_ref: providerRef,
          sent_at: sentAt,
          failure_reason: null,
          claimed_at: null,
          claimed_by: null,
          updated_at: sentAt,
        })
        .eq('id', row.id)
        .eq('status', 'sending'),
      row
    ).select('id').maybeSingle();

    if (error || !settled) {
      // The first write may have committed despite a lost response, or a
      // webhook may have settled the row concurrently. Never revert a terminal
      // row to sending. The fallback has the same claim guard, so it cannot
      // clear a newer lease either.
      const { data: parked, error: parkError } = await withPreviousClaim(
        db
          .schema('kunity')
          .from('withdrawal_payouts')
          .update({
            failure_reason: 'unrecorded:provider_paid_write_failed',
            ...(providerRef ? { provider_ref: providerRef } : {}),
            claimed_at: null,
            claimed_by: null,
            updated_at: new Date().toISOString(),
          })
          .eq('id', row.id)
          .eq('status', 'sending'),
        row
      ).select('id').maybeSingle();

      await raiseAlert({
        severity: 'critical',
        code: 'payout_paid_record_write_failed',
        message: 'Provider reported a paid payout but its sent write failed. Do not re-send; verify its current state and provider record.',
        details: { payout_id: row.id, reference: result.reference, parked: !!parked, park_error: parkError?.message ?? null },
      });
      return {
        payoutId: row.id,
        reference: result.reference,
        outcome: 'needs_review',
        reversed: false,
        message: `Provider reported payment, but recording sent failed (${error?.message ?? 'row changed concurrently'}). ` +
          (parkError ? `Review marker also failed (${parkError.message}). ` : parked ? 'Review marker saved. ' : 'Row changed concurrently; verify its current state. ') +
          'Do not re-send; verify the provider record and payout state.',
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
    if (reversed) await clearSendClaimOnFailedRow(db, row);
    return {
      payoutId: row.id,
      reference: result.reference,
      outcome: reversed ? 'failed' : 'retry',
      reversed,
      message: error
        ? `Provider rejected the payout and the reversal FAILED: ${error.message}. Manual correction required.`
        : reversed
          ? `Payout failed and the member's debit was reversed (${result.failureReason || result.error})`
          : 'Provider rejected the payout, but the reversal did not confirm success. Manual correction required.',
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
  const { error: parkError } = await withPreviousClaim(
    db
      .schema('kunity')
      .from('withdrawal_payouts')
      .update({
        status: 'sending',
        provider: 'najiki',
        // The send is no longer in flight. Clear the send claim so the
        // reconciliation lease can be acquired without waiting for an orphaned
        // dispatcher claim to expire. The claim predicate below prevents this
        // late response from clearing a newer worker's lease.
        claimed_at: null,
        claimed_by: null,
        // NEVER overwrite a reference we already hold with null. A retry that
        // fails before reaching the provider would otherwise erase the only key
        // that can reconcile the original attempt.
        ...(result.providerPayoutId || result.reference
          ? { provider_ref: result.providerPayoutId || result.reference }
          : {}),
        failure_reason: 'unconfirmed:awaiting_reconciliation',
        updated_at: new Date().toISOString(),
      })
      .eq('id', row.id)
      .eq('status', 'sending'),
    row
  );
  if (parkError) {
    return {
      payoutId: row.id,
      reference: result.reference,
      outcome: 'needs_review',
      reversed: false,
      message: `NaJiki outcome was ambiguous, but the reconciliation marker could not be saved (${parkError.message}). Do not re-send or reverse without verification.`,
    };
  }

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
/**
 * How long a row may sit in 'sending' with NO failure_reason before it is
 * treated as an interrupted claim.
 *
 * That shape is produced when a worker dies between claiming the row and
 * recording an outcome — a process kill, a deploy, or (the case that matters
 * here) the host terminating a request while it is talking to the provider.
 * Before this, nothing ever looked at those rows: reconciliation selects only
 * failure_reason = 'unconfirmed:awaiting_reconciliation', so a killed send left
 * the member's money in limbo with no automatic path out.
 *
 * It is deliberately longer than any provider call we make (35 s) so a send that
 * is merely slow is never polled while still in flight. Polling is read-only and
 * safe to repeat — it never re-sends.
 */
export const ORPHANED_CLAIM_AFTER_MS = 2 * 60 * 1000;

/**
 * Move interrupted claims into the reconcilable state.
 *
 * This does NOT send, reverse, or change any amount. It only attaches the
 * standard "awaiting reconciliation" marker to a row that already looks
 * reconciled-by-nobody, after it has been untouched for long enough that no send
 * can still be in progress. Reconciliation then polls NaJiki and drives it to a
 * terminal state on a later pass.
 *
 * The update is conditional (sending + null reason + old enough), so it cannot
 * overwrite a row that resolved in the meantime, and the marker it writes is
 * exactly the one the reconciler already understands.
 */
export async function recoverOrphanedPayouts(
  deps: DispatcherDeps,
  organizationId: string,
  max = 10,
  olderThanMs = ORPHANED_CLAIM_AFTER_MS
): Promise<number> {
  const { db } = deps;
  const cutoff = new Date(Date.now() - olderThanMs).toISOString();

  const { data: orphans, error } = await db
    .schema('kunity')
    .from('withdrawal_payouts')
    .select('id, claimed_at, claimed_by, updated_at, created_at')
    .eq('organization_id', organizationId)
    .eq('status', 'sending')
    .is('failure_reason', null)
    .order('updated_at', { ascending: true })
    .limit(max);

  if (error || !orphans?.length) return 0;

  let marked = 0;
  for (const row of orphans as any[]) {
    const touched = row.claimed_at || row.updated_at || row.created_at;
    const touchedMs = touched ? Date.parse(touched) : 0;
    // Still in flight, or an unparseable timestamp we refuse to guess at.
    if (!Number.isFinite(touchedMs) || touchedMs > Date.parse(cutoff)) continue;

    let query = db
      .schema('kunity')
      .from('withdrawal_payouts')
      .update({
        failure_reason: 'unconfirmed:awaiting_reconciliation',
        // The interrupted send is over; reconciliation now owns any lease.
        claimed_at: null,
        claimed_by: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', row.id)
      .eq('status', 'sending') // never stomp a row that settled meanwhile
      .is('failure_reason', null);
    query = withPreviousClaim(query, row);
    const { data: updated, error: updateErr } = await query
      .select('id')
      .maybeSingle();

    if (!updateErr && updated) {
      marked += 1;
      await raiseAlert({
        severity: 'warning',
        code: 'payout_orphaned_claim_recovered',
        message:
          'A payout was claimed but never recorded an outcome (the worker or request died mid-send). ' +
          'It has been marked for reconciliation. Nothing was re-sent or reversed.',
        details: { payout_id: row.id, untouched_since: touched },
      });
    }
  }
  return marked;
}

export async function dispatchPendingPayouts(
  deps: DispatcherDeps,
  organizationId: string,
  max = 10,
  payoutId?: string
): Promise<PayoutOutcome[]> {
  const { db } = deps;
  const outcomes: PayoutOutcome[] = [];

  for (let i = 0; i < max; i += 1) {
    const row = await claimNextPayout(db, organizationId, payoutId);
    if (!row) break;

    if (!row.destination_phone) {
      // No destination means we cannot send. Reverse rather than strand it.
      const { data: reversal, error } = await db.schema('kunity').rpc('reverse_failed_payout', {
        p_payout_id: row.id,
        p_reason: 'no destination phone number recorded on the payout',
        p_provider: 'najiki',
        p_provider_ref: null,
        // Nothing was ever sent: the row had no destination to send to. Safe.
        p_confirm_not_sent: true,
      });
      const reversed = !error && reversal?.reversed === true;
      if (reversed) await clearSendClaimOnFailedRow(db, row);
      outcomes.push({
        payoutId: row.id,
        reference: null,
        outcome: reversed ? 'failed' : 'retry',
        reversed,
        message: error
          ? `Payout has no destination phone and the reversal FAILED: ${error.message}`
          : reversed
            ? 'Payout had no destination phone; the debit was reversed.'
            : 'Payout has no destination phone, but the reversal did not confirm success. Manual correction required.',
      });
      continue;
    }

    const tenant = await resolveNajikiTenantCode(db, organizationId);
    if (!tenant.ok) {
      // Configuration problem, not a payout problem. Put it back untouched.
      await withPreviousClaim(
        db
          .schema('kunity')
          .from('withdrawal_payouts')
          .update({
            status: 'pending',
            claimed_at: null,
            claimed_by: null,
            updated_at: new Date().toISOString(),
          })
          .eq('id', row.id)
          .eq('status', 'sending'),
        row
      );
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
      // Lets the payout use THIS SACCO's NaJiki key when it has one. Absent on
      // a test double's request is harmless: no second argument is passed to it
      // and it never reads this field.
      organizationId: row.organization_id,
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
    // Only the real sender takes a client; a test double is called with one
    // argument above. Passing `db` here lets sendPayout resolve the SACCO's own
    // credential and changes nothing else.
    }, deps.sender ? undefined : db);

    // Say why. Before this, a refused send produced an error string that was
    // wrapped in an outcome object and dropped: no log line, no alert, nothing
    // to find. Diagnosing a stranded payout meant reading the source.
    if (result.attempted === false) {
      console.error(
        `[payout-dispatcher] REFUSED BEFORE SENDING payout=${row.id} org=${organizationId} ` +
        `amount=${row.amount} ${row.currency} destination=${row.destination_phone}: ${result.error}`
      );
    } else if (!result.ok) {
      console.error(
        `[payout-dispatcher] payout=${row.id} org=${organizationId} did not confirm: ` +
        `status=${result.status} http=${result.httpStatus} ambiguous=${result.ambiguous} ` +
        `error=${result.error ?? result.failureReason ?? 'none'}`
      );
    }

    const outcome = await settlePayout(db, row, result);
    if (outcome.outcome === 'failed') {
      console.error(
        `[payout-dispatcher] payout=${row.id} FAILED and reversed: ` +
        `${outcome.reversed ? 'debit returned to member' : 'REVERSAL FAILED — manual correction required'} ` +
        `(${outcome.message})`
      );
    }
    outcomes.push(outcome);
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
export const RECONCILE_AFTER_MS = 5 * 60 * 1000;

/**
 * A reconciliation read is short-lived, but overlapping cron deliveries and
 * the inline withdrawal path can still reach it together. Use the existing
 * claimed_at/claimed_by columns as a short database-backed lease. This needs no
 * schema change and works across serverless instances.
 *
 * The lease is only a concurrency guard, never a reason to resend. If a worker
 * dies, the next worker can take over after this interval using the exact old
 * claim as a compare-and-swap guard.
 */
export const RECONCILIATION_LEASE_MS = 2 * 60 * 1000;

const RECONCILIATION_REASON = 'unconfirmed:awaiting_reconciliation';

/** Internal state for a compare-and-swap reconciliation lease. */
interface ReconciliationLease {
  token: string;
  claimedAt: string;
}

function newReconciliationLeaseToken(): string {
  return newClaimToken('reconcile');
}

/** Add the exact lease ownership check to an update or read query. */
function withReconciliationLease(query: any, row: PayoutRow, lease: ReconciliationLease): any {
  return query
    .eq('id', row.id)
    .eq('claimed_at', lease.claimedAt)
    .eq('claimed_by', lease.token);
}

/** Compare the claim that was present when the candidate row was read. */
function withPreviousClaim(query: any, row: PayoutRow): any {
  const oldClaimedAt = (row as any).claimed_at;
  const oldClaimedBy = (row as any).claimed_by;
  query = oldClaimedAt == null
    ? query.is('claimed_at', null)
    : query.eq('claimed_at', oldClaimedAt);
  return oldClaimedBy == null
    ? query.is('claimed_by', null)
    : query.eq('claimed_by', oldClaimedBy);
}

/** Clear the exact send claim after a confirmed reversal. */
async function clearSendClaimOnFailedRow(db: any, row: PayoutRow): Promise<void> {
  try {
    const { error } = await withPreviousClaim(
      db
        .schema('kunity')
        .from('withdrawal_payouts')
        .update({
          claimed_at: null,
          claimed_by: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', row.id),
      row
    );
    if (error) console.warn(`[payout-dispatcher] could not clear failed claim for ${row.id}:`, error);
  } catch (error) {
    console.warn(`[payout-dispatcher] could not clear failed claim for ${row.id}:`, error);
  }
}

/** Clear the exact reconciliation lease after a reversal attempt. */
async function clearReconciliationLeaseOnFailedRow(
  db: any,
  row: PayoutRow,
  lease: ReconciliationLease
): Promise<void> {
  try {
    const { error } = await withReconciliationLease(
      db
        .schema('kunity')
        .from('withdrawal_payouts')
        .update({
          claimed_at: null,
          claimed_by: null,
          updated_at: new Date().toISOString(),
        }),
      row,
      lease
    );
    if (error) console.warn(`[payout-dispatcher] could not clear failed reconciliation lease for ${row.id}:`, error);
  } catch (error) {
    console.warn(`[payout-dispatcher] could not clear failed reconciliation lease for ${row.id}:`, error);
  }
}

/**
 * Atomically take a reconciliation lease. The old claim is part of the update
 * predicate: if another worker acquired or released a lease after our SELECT,
 * this update affects zero rows and we do not poll.
 */
async function acquireReconciliationLease(
  db: any,
  row: PayoutRow,
  now: number
): Promise<ReconciliationLease | null> {
  const claimedAt = new Date(now).toISOString();
  const lease = { token: newReconciliationLeaseToken(), claimedAt };
  let query = db
    .schema('kunity')
    .from('withdrawal_payouts')
    .update({ claimed_at: claimedAt, claimed_by: lease.token })
    .eq('status', 'sending')
    .eq('failure_reason', RECONCILIATION_REASON);

  query = withPreviousClaim(query, row);

  const { data, error } = await query.select('id').maybeSingle();
  return !error && data ? lease : null;
}

/** Release only our own lease; never clear a newer worker's claim. */
async function releaseReconciliationLease(
  db: any,
  row: PayoutRow,
  lease: ReconciliationLease
): Promise<void> {
  try {
    await withReconciliationLease(
      db
        .schema('kunity')
        .from('withdrawal_payouts')
        .update({
          claimed_at: null,
          claimed_by: null,
          updated_at: new Date().toISOString(),
        })
        .eq('status', 'sending')
        .eq('failure_reason', RECONCILIATION_REASON),
      row,
      lease
    );
  } catch (error) {
    // A lost lease is recoverable: its timestamp expires and a later worker can
    // take it over. Do not turn a read-only status failure into a payout retry.
    console.warn(`[payout-dispatcher] could not release reconciliation lease for ${row.id}:`, error);
  }
}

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
 * A short lease prevents overlapping workers from polling the same row. The
 * reversal is the safe direction: it runs only on an explicit NaJiki `failed`,
 * never on a timeout or an ambiguous response.
 */
export async function reconcileUnconfirmedPayouts(
  deps: DispatcherDeps,
  organizationId: string,
  max = 10,
  olderThanMs = RECONCILE_AFTER_MS
): Promise<PayoutOutcome[]> {
  const { db } = deps;
  const statusFetcher = deps.statusFetcher;
  const outcomes: PayoutOutcome[] = [];

  const { data: rows, error } = await db
    .schema('kunity')
    .from('withdrawal_payouts')
    .select('*')
    .eq('organization_id', organizationId)
    .eq('status', 'sending')
    .eq('failure_reason', RECONCILIATION_REASON)
    .order('updated_at', { ascending: true })
    .limit(max);

  if (error || !rows?.length) return outcomes;

  const now = Date.now();
  const cutoff = now - olderThanMs;

  for (const row of rows as PayoutRow[]) {
    const reference = (row as any).provider_ref as string | null;
    const updatedAt = (row as any).updated_at ? Date.parse((row as any).updated_at) : 0;
    if (Number.isFinite(updatedAt) && updatedAt > cutoff) {
      outcomes.push({
        payoutId: row.id,
        reference,
        outcome: 'retry',
        reversed: false,
        message: 'Too recent to poll; leaving it in flight.',
      });
      continue;
    }

    // A recent lease means another worker is already doing the read-only
    // provider lookup. Do not add a second concurrent poll.
    const oldClaimedAt = (row as any).claimed_at;
    const oldClaimedMs = oldClaimedAt ? Date.parse(oldClaimedAt) : Number.NaN;
    if (Number.isFinite(oldClaimedMs) && now - oldClaimedMs < RECONCILIATION_LEASE_MS) {
      outcomes.push({
        payoutId: row.id,
        reference,
        outcome: 'retry',
        reversed: false,
        message: 'Another reconciliation worker holds the lease; no provider call made.',
      });
      continue;
    }

    // Reconciliation needs NaJiki's reference, not our idempotency key. A missing
    // reference is a review condition, never a reason to send again. It does not
    // need a polling lease: the compare-and-swap below makes escalation safe
    // even when two workers read the same row.
    if (!reference) {
      let query = db
        .schema('kunity')
        .from('withdrawal_payouts')
        .update({
          failure_reason: 'unreconcilable:no_provider_reference',
          claimed_at: null,
          claimed_by: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', row.id)
        .eq('status', 'sending')
        .eq('failure_reason', RECONCILIATION_REASON)
        .is('provider_ref', null);
      query = withPreviousClaim(query, row);
      const { data: escalated, error: escalationError } = await query
        .select('id')
        .maybeSingle();

      if (escalationError) {
        await raiseAlert({
          severity: 'critical',
          code: 'payout_review_marker_write_failed',
          message: 'Could not mark a payout with no provider reference for review. Do not re-send or reverse without verification.',
          details: { payout_id: row.id, error: escalationError.message },
        });
      }
      outcomes.push({
        payoutId: row.id,
        reference: null,
        outcome: escalationError ? 'retry' : escalated ? 'needs_review' : 'retry',
        reversed: false,
        message: escalationError
          ? `Could not save review marker (${escalationError.message}); reconciliation will retry. Do not re-send or reverse without verification.`
          : escalated
            ? 'No provider reference; manual verification required. The debit was not reversed.'
            : 'Payout changed concurrently; verify its current state.',
      });
      continue;
    }

    const lease = await acquireReconciliationLease(db, row, now);
    if (!lease) {
      outcomes.push({
        payoutId: row.id,
        reference,
        outcome: 'retry',
        reversed: false,
        message: 'Could not acquire the reconciliation lease; no provider call made.',
      });
      continue;
    }

    let state: PayoutResult;
    try {
      // Pass the SACCO so a provisioned tenant's payout is read with its own key.
      // An injected fetcher keeps its old `(reference)` shape working.
      state = statusFetcher
        ? await statusFetcher(reference, organizationId)
        : await fetchPayoutStatus(reference, organizationId, db);
    } catch (error) {
      await releaseReconciliationLease(db, row, lease);
      outcomes.push({
        payoutId: row.id,
        reference,
        outcome: 'retry',
        reversed: false,
        message: `Provider status read failed (${error instanceof Error ? error.message : String(error)}); no payout was sent or reversed.`,
      });
      continue;
    }

    // A status read is a verdict only when the HTTP response itself succeeded.
    // Do not trust a status string in a 500/404 body: a proxy or provider error
    // can contain one, and reversing on that would be a blind money movement.
    // mapPayoutStatus also gives `ambiguous: true` precedence over `failed`.
    const statusReadFailed = typeof state.httpStatus === 'number' &&
      (state.httpStatus < 200 || state.httpStatus >= 300);
    const normalizedState = statusReadFailed || (state.ok && state.status !== 'success')
      ? { ...state, ok: false, ambiguous: true, status: 'unknown' as const }
      : state;
    const mappedStatus = mapPayoutStatus(normalizedState).status;

    if (mappedStatus === 'sent') {
      const { data: settled, error: settleError } = await withReconciliationLease(
        db
          .schema('kunity')
          .from('withdrawal_payouts')
          .update({
            status: 'sent',
            provider_ref: state.providerPayoutId || reference,
            sent_at: new Date().toISOString(),
            failure_reason: null,
            claimed_at: null,
            claimed_by: null,
            updated_at: new Date().toISOString(),
          })
          .eq('status', 'sending')
          .eq('failure_reason', RECONCILIATION_REASON),
        row,
        lease
      ).select('id').maybeSingle();

      if (settleError || !settled) {
        // The provider said paid. Never report a clean sent or send again. Try
        // to leave an explicit review marker; if that also fails, release the
        // lease and let a human inspect the row rather than risking a resend.
        if (settleError) {
          const { data: parked } = await withReconciliationLease(
            db
              .schema('kunity')
              .from('withdrawal_payouts')
              .update({
                failure_reason: 'unrecorded:provider_paid_write_failed',
                provider_ref: state.providerPayoutId || reference,
                claimed_at: null,
                claimed_by: null,
                updated_at: new Date().toISOString(),
              })
              .eq('status', 'sending')
              .eq('failure_reason', RECONCILIATION_REASON),
            row,
            lease
          ).select('id').maybeSingle();
          if (parked) {
            await raiseAlert({
              severity: 'critical',
              code: 'payout_paid_record_write_failed',
              message: 'Provider reported a paid payout during reconciliation but its sent write failed. Do not re-send; verify its current state and provider record.',
              details: { payout_id: row.id, reference: state.reference || reference },
            });
          }
        }
        await releaseReconciliationLease(db, row, lease);
        outcomes.push({
          payoutId: row.id,
          reference: state.reference || reference,
          outcome: settleError ? 'needs_review' : 'retry',
          reversed: false,
          message: settleError
            ? 'NaJiki confirmed payment but the sent write failed; manual review is required. Do not re-send.'
            : 'Payout changed concurrently while recording reconciliation; verify its current state.',
        });
        continue;
      }

      outcomes.push({
        payoutId: row.id,
        reference: state.reference || reference,
        outcome: 'sent',
        reversed: false,
        message: 'Reconciled: NaJiki confirmed the payout succeeded.',
      });
      continue;
    }

    if (mappedStatus === 'failed') {
      try {
        const { error: revErr, data: reversal } = await db.schema('kunity').rpc('reverse_failed_payout', {
          p_payout_id: row.id,
          p_reason: (state.failureReason || 'NaJiki reports the payout failed').slice(0, 200),
          p_provider: 'najiki',
          p_provider_ref: state.providerPayoutId || reference,
          // This branch is reached only after an explicit provider failure.
          // Ambiguous responses never reach this reversal.
          p_confirm_not_sent: true,
        });
        const reversed = !revErr && reversal?.reversed === true;
        // reverse_failed_payout locks the row and refuses a sent/already
        // reversed payout. The exact lease token makes this cleanup safe even
        // if the RPC committed and its response was lost.
        await clearReconciliationLeaseOnFailedRow(db, row, lease);
        if (!reversed) await releaseReconciliationLease(db, row, lease);

        outcomes.push({
          payoutId: row.id,
          reference: state.reference || reference,
          outcome: reversed ? 'failed' : 'retry',
          reversed,
          message: reversed
            ? `Reconciled: payout failed, member's debit reversed (${state.failureReason || 'no reason given'})`
            : `Reconciled as failed but the reversal FAILED: ${revErr?.message ?? 'unknown'}. Manual correction required.`,
        });
      } catch (error) {
        // The RPC can commit and still lose its response. If it did commit,
        // clean the terminal lease; otherwise release only our sending lease.
        await clearReconciliationLeaseOnFailedRow(db, row, lease);
        await releaseReconciliationLease(db, row, lease);
        outcomes.push({
          payoutId: row.id,
          reference: state.reference || reference,
          outcome: 'retry',
          reversed: false,
          message: `Provider confirmed failure but reversal could not be recorded (${error instanceof Error ? error.message : String(error)}); manual correction required. Do not re-send.`,
        });
      }
      continue;
    }

    // Still pending/processing, or NaJiki could not be reached. Release the
    // lease and back off; this is a status read, never another payout send.
    await releaseReconciliationLease(db, row, lease);
    outcomes.push({
      payoutId: row.id,
      reference: state.reference || reference,
      outcome: 'retry',
      reversed: false,
      message: `Still unconfirmed (${state.status}${state.error ? `: ${state.error}` : ''}); will poll again after the backoff window.`,
    });
  }

  return outcomes;
}
