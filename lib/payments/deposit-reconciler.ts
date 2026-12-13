// ============================================================================
// Deposit reconciliation — the collection-side counterpart of
// reconcileUnconfirmedPayouts.
//
// WHY THIS EXISTS
//
//   Withdrawals had a reconciler. Deposits had NOTHING. A payment_requests row
//   written at intent creation stays 'pending' unless a NaJiki webhook arrives
//   and settles it. If that webhook is lost, never sent, or the member closes
//   the tab mid-payment, the row sits at 'pending' forever and the member's
//   money is invisible to kunity.
//
//   Production had 57 such rows. One was a real 5,000 UGX deposit created the
//   same afternoon as three stuck payouts.
//
// HOW IT RESOLVES
//
//   NaJiki's GET /api/payments/:reference resolves a non-terminal payment
//   against the provider before answering, so one call returns either a
//   terminal state or a genuinely-still-in-flight one.
//
//   Settlement goes through kunity.process_najiki_webhook — the SAME RPC the
//   webhook route calls. There is deliberately no second "credit the member"
//   implementation: two ways to record a payment is how the two drift apart.
//   The RPC is idempotent on the reference, so a reconciliation that races a
//   webhook loses harmlessly.
//
// WHAT IT REFUSES TO DO
//
//   - It never invents a success. A provider state that is not explicitly
//     successful stays pending for a later pass.
//   - It never settles a row whose amount disagrees with the provider. A
//     mismatch is an alert, not a credit.
//   - It only looks at inbound rows; a withdrawal is not a deposit.
// ============================================================================

import { resolveNajikiBaseUrl } from '../najiki-url';
import { raiseAlert } from '../ops-alerts';
import { resolveNajikiTenantCode } from './tenant-code';
import { resolveNajikiCredential, resolveNajikiCredentialForOrganization } from './tenant-credentials';

/**
 * Timeout for ONE provider status call.
 *
 * This is not a free choice — it has to fit inside the route's budget
 * (`maxDuration = 60` in /api/cron/tick):
 *
 *     organisations x batch x timeout  <=  budget
 *
 * The first version used 15 s with a batch of 5, which is 75 s of possible
 * waiting for a single organisation. A tick that took longer than the platform
 * allows was killed mid-run: the member's browser saw 499s against the same
 * host, payouts in that tick never reached their stages, and the reconciler
 * looked like it was doing nothing at all.
 *
 * 6 s is generous for a status lookup that NaJiki answers from its own row, and
 * 5 x 6 s leaves room for the payout and health stages in the same tick.
 */
export const DEPOSIT_PROVIDER_TIMEOUT_MS = 6_000;

/** How long a deposit must sit untouched before we ask NaJiki about it. */
export const DEPOSIT_RECONCILE_AFTER_MS = 5 * 60 * 1000;

/**
 * A row touched within this window is being handled by someone else.
 *
 * The tick route gates on the same value. Two components that disagree about
 * what "stale" means is how the tick came to re-read rows the reconciler then
 * refused to look at.
 */
export const DEPOSIT_TOUCHED_RECENTLY_MS = 2 * 60 * 1000;

/** Give up asking after this long, and alert instead. */
export const DEPOSIT_ABANDON_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Stop polling a reference the provider no longer knows about.
 *
 * Production had 19 pending rows whose references NaJiki reports as `failed`,
 * the oldest from 2026-07-04. Asking again every five minutes for months costs a
 * provider call each time and tells us nothing new.
 *
 * Seven days is deliberately generous: a mobile-money payment is settled or
 * dead well inside a week, and this only stops the *polling*. The row keeps its
 * status and is surfaced for a human, never silently rewritten.
 */
export const DEPOSIT_REFERENCE_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;


/**
 * Last stale-count alerted per organisation, for this worker instance only.
 *
 * In-process on purpose: the goal is to stop a single warm instance screaming
 * every minute. A cold start (or a second instance) repeating the alert once is
 * harmless, whereas a table read on every tick is not worth the round trip.
 */
const staleAlertSignatures = new Map<string, number>();

export interface DepositReconcileOutcome {
  requestId: string;
  reference: string | null;
  outcome: 'settled' | 'still_pending' | 'mismatch' | 'abandoned' | 'skipped' | 'retry' | 'stale';
  message: string;
}

export interface ProviderDepositState {
  ok: boolean;
  httpStatus: number;
  state?: string | null;
  amount?: number | null;
  currency?: string | null;
  fee?: number | null;
  error?: string;
  raw?: unknown;
}

export interface DepositReconcileDeps {
  /**
   * Fetches the authoritative provider state for one reference.
   * Injectable so the behaviour can be tested without the network.
   */
  fetchStatus?: (reference: string, tenantCode: string) => Promise<ProviderDepositState>;
  /** Member receipt sender. Injectable so reconciliation tests can prove which
   * settled payment types actually produce a notification. */
  notifySettled?: (db: any, result: any, reference: string) => Promise<void>;
}

/**
 * Ask NaJiki what happened to one pending deposit.
 *
 * Mirrors app/api/payments/[intentId]/route.ts, including the tenantCode query
 * parameter, because NaJiki scopes a payment lookup to the tenant that owns it.
 */
export async function defaultFetchDepositStatus(
  reference: string,
  tenantCode: string,
  /**
   * The SACCO this deposit belongs to, and an optional service-role client.
   *
   * Both optional so the injectable `fetchStatus` seam and every existing test
   * double with signature `(reference, tenantCode)` keep working untouched.
   * When supplied, the lookup authenticates with that SACCO's own NaJiki key
   * instead of the shared one — otherwise a provisioned SACCO's deposits would
   * stop being reconciled against NaJiki.
   */
  organizationId?: string | null,
  resolveDb?: any
): Promise<ProviderDepositState> {
  let apiUrl: string;
  try {
    apiUrl = resolveNajikiBaseUrl();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[deposit-reconcile] cannot address NaJiki: ${message}`);
    return { ok: false, httpStatus: 0, error: message };
  }

  const credential = resolveDb
    ? await resolveNajikiCredentialForOrganization(resolveDb, organizationId ?? null)
    : resolveNajikiCredential(null, {});
  for (const warning of credential.warnings) console.warn(warning);
  const apiKey = (credential.apiKey || '').trim();

  if (!apiKey) {
    return {
      ok: false,
      httpStatus: 0,
      error: credential.refused
        ? 'This SACCO has a NaJiki credential that cannot be read; refusing to reconcile its deposit'
        : 'NAJIKI_API_KEY is not configured',
    };
  }

  try {
    const response = await fetch(
      `${apiUrl}/api/payments/${encodeURIComponent(reference)}?tenantCode=${encodeURIComponent(tenantCode)}`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(DEPOSIT_PROVIDER_TIMEOUT_MS),
      }
    );

    const text = await response.text();
    let body: Record<string, any> = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      return {
        ok: false,
        httpStatus: response.status,
        error: `non-JSON answer (HTTP ${response.status})`,
      };
    }

    // NaJiki has used both envelopes; accept either.
    const data = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, any>;

    return {
      ok: response.ok,
      httpStatus: response.status,
      state: String(data.status ?? data.state ?? '').toLowerCase() || null,
      amount: data.amount === undefined || data.amount === null ? null : Number(data.amount),
      currency: (data.currency as string) ?? null,
      fee: data.fee === undefined || data.fee === null ? null : Number(data.fee),
      raw: body,
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, httpStatus: 0, error: message };
  }
}

/**
 * Reconcile stale pending deposits for one organization.
 *
 * Returns one outcome per row considered. Never throws for a single bad row.
 */
export async function reconcilePendingDeposits(
  deps: DepositReconcileDeps & { db: any },
  organizationId: string,
  max = 5,
  olderThanMs = DEPOSIT_RECONCILE_AFTER_MS
): Promise<DepositReconcileOutcome[]> {
  const { db } = deps;
  const fetchStatus = deps.fetchStatus ?? defaultFetchDepositStatus;

  // Only inbound collections. Narrowing is done with plain equality filters and
  // the age/reference checks below, deliberately:
  //
  //   - `.not('internal_reference','is',null)` excludes rows with NO reference,
  //     but those are exactly the deposits most at risk (created, never
  //     addressable). Skipping them silently in SQL would hide them forever.
  //   - filtering `created_at` in SQL relies on the database's clock and
  //     timezone agreeing with the worker's. Comparing parsed timestamps in JS
  //     removes that class of bug entirely and costs nothing at this volume.
  const { data: rows, error } = await db
    .schema('kunity')
    .from('payment_requests')
    .select('id, amount, currency, fee, internal_reference, payment_type, loan_id, status, created_at, updated_at, phone_number')
    .eq('organization_id', organizationId)
    .eq('status', 'pending')
    .eq('direction', 'inbound')
    .order('created_at', { ascending: true })
    .limit(max * 4);

  if (error) {
    console.error(`[deposit-reconcile] org=${organizationId} could not read pending deposits: ${error.message}`);
    return [];
  }
  if (!rows?.length) return [];

  const now = Date.now();
  const cutoffMs = now - olderThanMs;
  const staleBeforeMs = now - DEPOSIT_REFERENCE_STALE_AFTER_MS;

  // Wait out someone ELSE's attempt, not our own.
  //
  // The new code rolled out while the previous deploy was still running, so two
  // reconcilers were alive at once. A row one of them had just touched could not
  // settle for the other, and the row visibly aged out of the polling window
  // while it was being worked on.
  //
  // The guard therefore keys on `updated_at` — the sign that a webhook or another
  // worker just handled the row — and is far shorter than the created_at cutoff.
  const recentlyTouched = now - DEPOSIT_TOUCHED_RECENTLY_MS;

  const aged = (rows as any[]).filter((row) => {
    const created = Date.parse(row.created_at);
    // An unparseable timestamp is not a reason to skip money: treat it as old
    // enough to look at, which is the safe direction.
    if (Number.isFinite(created) && created > cutoffMs) return false;

    const touched = Date.parse(row.updated_at);
    // Still being worked on by a webhook or another worker: leave it alone.
    if (Number.isFinite(touched) && touched > recentlyTouched) return false;

    return true;
  });

  // Old enough to have died. Still pending means the provider never gave a
  // terminal answer that reached us; polling it again changes nothing.
  const stale = aged.filter((row) => {
    const created = Date.parse(row.created_at);
    return Number.isFinite(created) && created < staleBeforeMs;
  });

  const candidates = aged
    .filter((row) => {
      const created = Date.parse(row.created_at);
      return !Number.isFinite(created) || created >= staleBeforeMs;
    })
    .slice(0, max);

  const staleOutcomes: DepositReconcileOutcome[] = stale.map((row) => ({
    requestId: row.id,
    reference: row.internal_reference ?? null,
    outcome: 'stale' as const,
    message: `reference older than ${Math.round(
      DEPOSIT_REFERENCE_STALE_AFTER_MS / 86_400_000
    )} days and still pending; no longer polled, needs a human`,
  }));

  // EVERY exit path below must go through this, not `return ...`.
  //
  // Two early returns previously dropped staleOutcomes entirely: the "nothing
  // left to poll" path and the "no tenant code" path. Production is exactly the
  // first case — every one of the 19 pending rows is older than the window — so
  // the stale alert was unreachable code and those deposits were invisible for
  // the second time, by a different route.
  const withStale = async (results: DepositReconcileOutcome[]): Promise<DepositReconcileOutcome[]> => {
    if (staleOutcomes.length > 0) {
      // The set changes only when a row ages past the window, and that is
      // measured in days. Fire once per distinct size rather than on every tick:
      // an alert every minute for rows that will never change is how a real
      // alert gets ignored.
      const signature = `${organizationId}:${staleOutcomes.length}`;
      if (staleAlertSignatures.get(signature) !== staleOutcomes.length) {
        staleAlertSignatures.set(signature, staleOutcomes.length);
        console.warn(
          `[deposit-reconcile] org=${organizationId} now has ${staleOutcomes.length} reference(s) too old to ` +
            `poll; they stay pending and need a human decision`
        );
        await raiseAlert({
          severity: 'warning',
          code: 'deposits_stale_references',
          message:
            'Pending deposits older than the polling window are no longer checked automatically. ' +
            'Each needs a manual decision against the provider.',
          details: {
            organizationId,
            count: staleOutcomes.length,
            request_ids: staleOutcomes.map((o) => o.requestId),
          },
        });
      }
    }
    return [...results, ...staleOutcomes];
  };

  if (candidates.length === 0) return withStale([]);

  // Resolve the tenant once per organization, but never bail out on all rows
  // because of it.
  //
  // An earlier version returned `skipped` for every candidate when the lookup
  // failed. That is correct about the failure and terrible about the money: one
  // misconfigured org silently hides every stuck deposit it owns. Each row now
  // carries its own skip reason so the tick can report a count instead of
  // swallowing it.
  const tenant = await resolveNajikiTenantCode(db, organizationId);

  const outcomes: DepositReconcileOutcome[] = [];

  if (!tenant.ok || !tenant.tenantCode) {
    const reason = tenant.error ?? 'no tenant code resolved';
    console.error(
      `[deposit-reconcile] org=${organizationId} has no usable NaJiki tenant code ` +
        `(${reason}); ${candidates.length} pending deposit(s) cannot be checked`
    );
    await raiseAlert({
      severity: 'warning',
      code: 'deposit_tenant_unresolved',
      message:
        'A SACCO has pending deposits that cannot be reconciled because no NaJiki tenant code resolves. Those deposits will stay pending.',
      details: { organizationId, pending_deposits: candidates.length, error: reason },
    });
    return withStale(
      candidates.map((row: any) => ({
        requestId: row.id,
        reference: row.internal_reference,
        outcome: 'skipped' as const,
        message: `No NaJiki tenant code for this organization (${reason}); cannot reconcile.`,
      }))
    );
  }

  for (const row of candidates as any[]) {
    const reference = String(row.internal_reference);
    const expected = Number(row.amount);

    // Pass the SACCO (and the client) so a provisioned tenant's deposit is read
    // with its own key. An injected fetchStatus keeps its `(reference, code)`
    // shape and is unaffected.
    const result = deps.fetchStatus
      ? await fetchStatus(reference, tenant.tenantCode)
      : await defaultFetchDepositStatus(reference, tenant.tenantCode, organizationId, db);

    if (!result.ok) {
      outcomes.push({
        requestId: row.id,
        reference,
        outcome: 'retry',
        message: `provider lookup failed (HTTP ${result.httpStatus}): ${result.error ?? 'no detail'}`,
      });
      continue;
    }

    const state = String(result.state ?? '').toLowerCase();

    // ---- Terminal success --------------------------------------------------
    if (state === 'success' || state === 'successful' || state === 'completed' || state === 'paid') {
      // Amount check before crediting. A provider amount that disagrees with the
      // intent is an alert, never a credit: settling it would put the wrong
      // figure into the member's savings.
      if (result.amount !== null && result.amount !== undefined) {
        const providerAmount = Number(result.amount);
        if (!Number.isFinite(providerAmount) || Math.abs(providerAmount - expected) > 0.009) {
          console.error(
            `[deposit-reconcile] AMOUNT MISMATCH request=${row.id} ref=${reference} ` +
              `ours=${expected} provider=${result.amount}; refusing to settle`
          );
          await raiseAlert({
            severity: 'critical',
            code: 'deposit_amount_mismatch',
            message:
              'A provider-reported deposit amount does not match the recorded intent. Not settled; needs a human decision.',
            details: { request_id: row.id, reference, recorded: expected, provider: result.amount },
          });
          outcomes.push({
            requestId: row.id,
            reference,
            outcome: 'mismatch',
            message: `provider amount ${result.amount} != recorded ${expected}`,
          });
          continue;
        }
      }

      const fee =
        result.fee !== null && result.fee !== undefined && Number.isFinite(Number(result.fee))
          ? Number(result.fee)
          : Number(row.fee) || 0;

      if (fee > expected) {
        outcomes.push({
          requestId: row.id,
          reference,
          outcome: 'mismatch',
          message: `provider fee ${fee} exceeds the amount ${expected}`,
        });
        continue;
      }

      // Settle through the same RPC the webhook uses. Idempotent on reference.
      const { data, error: rpcError } = await db.schema('kunity').rpc('process_najiki_webhook', {
        p_reference: reference,
        p_status: 'success',
        p_amount: expected,
        p_fee: fee,
        p_external_entity_id: null,
        p_payment_type: row.payment_type,
        p_payload: {
          source: 'reconciled_by_cron',
          reference,
          currency: row.currency,
          paymentType: row.payment_type,
          loanId: row.loan_id,
        },
      });

      if (rpcError) {
        outcomes.push({
          requestId: row.id,
          reference,
          outcome: 'retry',
          message: `settle failed: ${rpcError.message}`,
        });
        continue;
      }
      if (data && data.success === false) {
        // The RPC refusing is not a failure to retry blindly: it usually means a
        // webhook already settled it, or a guard rejected it. Record, don't loop.
        outcomes.push({
          requestId: row.id,
          reference,
          outcome: 'skipped',
          message: `ledger refused the settlement: ${String(data.error ?? 'no reason')}`,
        });
        continue;
      }

      // ---- DID THE LEDGER ACTUALLY MOVE? ------------------------------------
      //
      // process_najiki_webhook is idempotent: when the row is already settled it
      // answers "Already processed" instead of crediting again. That answer has
      // no `success` field, so `data.success === false` is false for BOTH
      // "just settled" and "was already settled".
      //
      // Treating both as a fresh settlement sent the member a receipt for money
      // that was credited long ago. Only `journal_entry_id` in this response
      // proves THIS call wrote the entry.
      const journalEntryId = data?.journal_entry_id ?? null;
      const alreadyProcessed = String(data?.message ?? '').toLowerCase().includes('already processed');

      // BUY_SMS is a deliberate exception INSIDE the RPC: it records the top-up
      // and returns early with "SMS top-up recorded" and NO journal entry,
      // because those are credited application-side from wallet_transactions.
      // Requiring a journal entry here would leave every settled SMS top-up
      // permanently pending and re-polled forever.
      //
      // The same answer is NOT accepted for a deposit, where a success without a
      // ledger entry is a bookkeeping failure and must stay pending.
      const recordedWithoutJournal = /sms top-?up recorded/i.test(String(data?.message ?? ''));

      const settledNow =
        !alreadyProcessed && (journalEntryId !== null || recordedWithoutJournal);

      // ---- BUY_SMS is settled, but NOT recorded by the RPC -------------------
      //
      // The RPC sets status='success' and returns, leaving the credit to
      // wallet_transactions on the application side. Our cron has no such step,
      // so without this write the row is reported settled and then re-read as
      // 'pending' on the next tick — forever.
      //
      // Narrow on purpose: only the exact "SMS top-up recorded" answer, only for
      // a BUY_SMS row that is still pending. A deposit must never be closed on
      // an SMS answer.
      if (settledNow && recordedWithoutJournal) {
        const isSmsTopUp = String(row.payment_type ?? '').toUpperCase() === 'BUY_SMS';
        if (!isSmsTopUp) {
          outcomes.push({
            requestId: row.id,
            reference,
            outcome: 'skipped',
            message: `ledger reported "${String(data?.message ?? '')}" for a ${row.payment_type} row; needs review`,
          });
          continue;
        }
        const nowIso = new Date().toISOString();
        const { error: smsUpdateError } = await db
          .schema('kunity')
          .from('payment_requests')
          .update({ status: 'success', completed_at: nowIso, updated_at: nowIso })
          .eq('id', row.id)
          .eq('status', 'pending');

        if (smsUpdateError) {
          outcomes.push({
            requestId: row.id,
            reference,
            outcome: 'retry',
            message: `could not mark the SMS top-up settled: ${smsUpdateError.message}`,
          });
          continue;
        }
      }

      if (!settledNow) {
        outcomes.push({
          requestId: row.id,
          reference,
          outcome: 'skipped',
          message: alreadyProcessed
            ? 'ledger reports this deposit was already settled'
            : 'ledger returned no journal entry; nothing credited',
        });
        continue;
      }

      // A recovery may race the webhook; send the same receipt it would have.
      //
      // notifySettledPayment selects the correct template per payment type:
      // deposit, account activation, or allocated loan repayment. An earlier
      // version restricted this to deposits because that function used to send
      // a generic "deposit settled" message for every type. Keep BUY_SMS out:
      // it is an admin wallet top-up, not a member receipt.
      const paymentType = String(row.payment_type ?? '').toLowerCase();
      const shouldNotify = ['deposit', 'savings', 'account_activation', 'loan_repayment'].includes(paymentType);
      if (shouldNotify) {
        try {
          const notifySettled = deps.notifySettled ?? (
            await import('../money-notifications')
          ).notifySettledPayment;
          await notifySettled(db as any, data, reference);
        } catch (error: any) {
          console.warn(
            `[deposit-reconcile] receipt notification failed for ${reference}: ${error?.message ?? error}`
          );
        }
      } else {
        console.log(
          `[deposit-reconcile] settled a ${row.payment_type} row (${reference}); no member receipt sent`
        );
      }

      console.log(
        `[deposit-reconcile] SETTLED request=${row.id} ref=${reference} amount=${expected} entry=${journalEntryId}`
      );
      outcomes.push({
        requestId: row.id,
        reference,
        outcome: 'settled',
        message: `settled ${expected} ${row.currency} after provider confirmed success`,
      });
      continue;
    }

    // ---- Terminal failure --------------------------------------------------
    if (state === 'failed' || state === 'cancelled' || state === 'canceled' || state === 'expired') {
      const { error: failError } = await db
        .schema('kunity')
        .from('payment_requests')
        .update({
          status: 'failed',
          failure_reason: `provider reported ${state} during reconciliation`,
          updated_at: new Date().toISOString(),
        })
        .eq('id', row.id)
        .eq('status', 'pending');

      if (failError) {
        outcomes.push({
          requestId: row.id,
          reference,
          outcome: 'retry',
          message: `could not record failure: ${failError.message}`,
        });
        continue;
      }
      outcomes.push({
        requestId: row.id,
        reference,
        outcome: 'abandoned',
        message: `provider reported ${state}; marked failed`,
      });
      continue;
    }

    // ---- Still in flight, or an unrecognised state -------------------------
    // Anything we cannot positively call a success or a failure stays pending.
    // Guessing here would either credit money that never arrived or write off a
    // deposit that still might.
    //
    // A row pending far too long needs a human. Alert once per row per run; do
    // not silently rot.
    const age = Date.now() - Date.parse(row.created_at);
    if (age > DEPOSIT_ABANDON_AFTER_MS) {
      await raiseAlert({
        severity: 'warning',
        code: 'deposit_unreconcilable_age',
        message: 'A deposit has been pending for over 24h and the provider still reports no terminal state.',
        details: {
          request_id: row.id,
          reference,
          state: state || 'unknown',
          age_hours: Math.round(age / 3_600_000),
        },
      });
      outcomes.push({
        requestId: row.id,
        reference,
        outcome: 'abandoned',
        message: `pending for ${Math.round(age / 3_600_000)}h; provider state "${state || 'unknown'}"`,
      });
      continue;
    }

    outcomes.push({
      requestId: row.id,
      reference,
      outcome: 'still_pending',
      message: `provider state "${state || 'unknown'}"`,
    });
  }

  return withStale(outcomes);
}
