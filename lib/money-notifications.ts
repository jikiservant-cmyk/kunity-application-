import { createClient } from '@supabase/supabase-js';
import { sendSms } from './sms';

/**
 * Member notifications for money movements. Round 10, Task 2.
 *
 * THE ONE RULE THIS MODULE EXISTS TO ENFORCE
 *
 *   A messaging failure must never affect a money transaction. Every function
 *   here returns a result and never throws; the caller wraps it in try/catch as
 *   well, because two independent guards are cheaper than one bug.
 *
 *   Money has already been committed by the time anything here runs. The
 *   transaction is over. There is nothing to roll back, and there must be
 *   nothing for a messaging error to unwind.
 *
 * IDEMPOTENCY
 *
 *   Each message carries a deterministic key derived from the event it
 *   describes — a journal entry id, a loan id plus a state transition. That key
 *   is passed to `sendSms`, which uses it for BOTH the SMS-wallet debit and the
 *   NaJiki dispatch header. So a retried request, a replayed RPC result, or a
 *   webhook delivered twice cannot send (or charge for) a second SMS.
 *
 *   This matters more than it looks: the deposit path has had this property
 *   since an earlier round (`deposit-sms-${reference}`), and the new money paths
 *   must not regress it.
 *
 * WHAT IS SENT
 *
 *   withdraw  -> WITHDRAWAL_ALERT   (confirmed money out)
 *   loan      -> LOAN_APPLICATION   (received, pending decision)
 *   repay     -> REPAYMENT_RECEIPT  (confirmed money in against the loan)
 *   disbursement -> LOAN_DISBURSED  (sent by the admin route, not here)
 *   approval/rejection -> LOAN_APPROVED / LOAN_REJECTED (admin route)
 *
 *   `sendSms` resolves a tenant's customised template for the event type if one
 *   exists, so these event codes are also the template keys an operator can
 *   override in the admin SMS templates screen. The literal `message` below is
 *   the fallback used when no template is configured.
 *
 * WHAT IS NOT SENT HERE, AND WHY
 *
 *   Loan due / overdue reminders. Those are not triggered by a member action —
 *   they are produced by a scheduler reading kunity.run_loan_overdue_sweep().
 *   They live in app/api/cron/loan-reminders/route.ts so that a Najiki outage
 *   cannot roll back a sweep, and so the reminder cannot be fired by a member
 *   pressing a button.
 */

export type MoneyAction = 'withdraw' | 'loan' | 'repay';

export interface NotifyInput {
  action: MoneyAction;
  organizationId: string;
  memberId: string;
  result: unknown;
  /** Free-text tag for logs, e.g. 'member-transactions'. */
  source?: string;
}

/** Loose type: `.schema('kunity' | 'public')` is used, and there are no generated DB types here. */
type AnyClient = ReturnType<typeof createClient<any, any, any>>;

export interface NotifyOutcome {
  attempted: boolean;
  sent: boolean;
  skippedReason?: string;
  error?: string;
}

function serviceClient(): AnyClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !key) return null;
  return createClient<any, any, any>(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  }) as AnyClient;
}

/** 1234567.5 -> "1,234,567.50"; 1234567 -> "1,234,567". */
export function formatUGX(amount: unknown): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString('en-UG', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
}

/**
 * Resolves the SMS tenant for a SACCO organization.
 *
 * VERIFIED, NOT ASSUMED: for SACCO, the SMS tenant id IS the organization id.
 * `public.tenants` has no `organization_id` column, and every existing SMS path
 * treats them as the same value — app/api/admin/sms/send resolves
 * `tenantId = adminAuth.tenantId` and then filters `members.organization_id =
 * tenantId`; app/api/webhooks/najiki calls sendSms with
 * `tenantId: depInfo.organization_id`. This function follows the same
 * convention and does not invent a new mapping.
 *
 * It still returns null rather than guessing when no tenant row exists, so the
 * caller can report "no SMS tenant configured" instead of sending against a
 * dangling id.
 */
async function resolveTenantId(
  supabase: AnyClient,
  organizationId: string
): Promise<string | null> {
  try {
    const { data } = await supabase
      .schema('public')
      .from('tenants')
      .select('id')
      .eq('id', organizationId)
      .maybeSingle();
    return data?.id ? String(data.id) : null;
  } catch (e) {
    console.warn('[money-notifications] tenant lookup failed:', e);
    return null;
  }
}

async function memberContact(
  supabase: AnyClient,
  memberId: string
): Promise<{ phone: string | null; firstName: string }> {
  try {
    const { data } = await supabase
      .schema('kunity')
      .from('members')
      .select('phone, first_name')
      .eq('id', memberId)
      .maybeSingle();
    return {
      phone: data?.phone ? String(data.phone) : null,
      firstName: data?.first_name ? String(data.first_name) : 'Member',
    };
  } catch {
    return { phone: null, firstName: 'Member' };
  }
}

/**
 * Sends one message, swallowing everything. Never throws.
 */
async function dispatch(params: {
  supabase: AnyClient;
  organizationId: string;
  memberId: string;
  eventType: string;
  key: string;
  message: (firstName: string) => string;
  templateData: (firstName: string) => Record<string, string | number>;
  source?: string;
}): Promise<NotifyOutcome> {
  try {
    const tenantId = await resolveTenantId(params.supabase, params.organizationId);
    if (!tenantId) {
      return { attempted: false, sent: false, skippedReason: 'no SMS tenant for organization' };
    }

    const { phone, firstName } = await memberContact(params.supabase, params.memberId);
    if (!phone) {
      return { attempted: false, sent: false, skippedReason: 'member has no phone number' };
    }

    const sms = await sendSms({
      tenantId,
      recipientPhone: phone,
      message: params.message(firstName),
      eventType: params.eventType,
      templateData: params.templateData(firstName),
      idempotencyKey: params.key,
    });

    if (!sms.success) {
      // Expected causes: SMS wallet empty, NaJiki down, gateway misconfigured.
      // None of them is a money problem, so none of them is escalated.
      console.warn(
        `[money-notifications] ${params.eventType} not sent (${params.source ?? 'unknown'}): ${sms.error}`
      );
      return { attempted: true, sent: false, error: sms.error };
    }

    return { attempted: true, sent: true };
  } catch (e) {
    console.error(`[money-notifications] ${params.eventType} threw (suppressed):`, e);
    return { attempted: true, sent: false, error: e instanceof Error ? e.message : 'unknown' };
  }
}


/** Send the same receipt for a newly settled webhook or status-poll recovery.
 * Never send on an already-processed result: the other settlement path owns it.
 * Delivery is best effort and must not change the committed payment result.
 */
export async function notifySettledPayment(supabase: AnyClient, result: any, reference: string): Promise<void> {
  if (!['Success recorded. Journal entries created.', 'Account activation successful'].includes(result?.message) || !result.payment_request_id) return;
  try {
    const { data, error } = await supabase.schema('kunity').from('payment_requests')
      .select('amount,payment_type,internal_reference,organization_id,member_id,members(first_name,phone)')
      .eq('id', result.payment_request_id).maybeSingle();
    if (error || !data?.members) {
      console.warn('[payment-sms] Could not load payment recipient', error?.message);
      return;
    }
    const member = data.members as any;
    if (!member.phone) { console.warn('[payment-sms] Member has no phone'); return; }
    const activation = data.payment_type === 'account_activation' || String(data.internal_reference || '').startsWith('PAY-ACT-');
    const repayment = String(data.payment_type || '').toLowerCase() === 'loan_repayment';
    // Some repayments are held in savings when a loan cannot be identified.
    // Never use an 'applied to your loan' template for that outcome.
    if (repayment && !result.loan_id) {
      console.warn('[payment-sms] Loan repayment held without a loan; receipt requires manual review');
      return;
    }
    // A deposit receipt describes the amount actually credited, not the gross
    // amount before processing fees. Do not make up a figure if absent.
    const credited = Number(result.net_amount);
    if (!activation && !repayment && (result.net_amount == null || !Number.isFinite(credited) || credited < 0)) {
      console.warn('[payment-sms] Deposit net amount missing; receipt requires review');
      return;
    }
    const receiptAmount = !activation && !repayment ? credited : data.amount;
    const message = activation
      ? 'Dear {{first_name}}, we have received your membership activation fee of UGX {{amount}}. TxRef: {{tx_ref}}. Thank you!'
      : repayment
      ? 'Dear {{first_name}}, your loan repayment of UGX {{amount}} has been received and applied to your loan. TxRef: {{tx_ref}}. Thank you!'
      : 'UGX {{amount}} has been deposited into your SACCO account. Transaction ID: {{tx_ref}}.';
    const sms = await sendSms({
      tenantId: data.organization_id, recipientPhone: member.phone, message,
      eventType: activation ? 'ACTIVATION_RECEIPT' : repayment ? 'LOAN_REPAYMENT_RECEIPT' : 'DEPOSIT_ALERT',
      templateData: { first_name: member.first_name || 'Member', amount: formatUGX(receiptAmount), tx_ref: reference, payment_type: activation ? 'Account Activation Deposit' : repayment ? 'Loan Repayment' : 'Savings Deposit' },
      idempotencyKey: `deposit-sms-${reference}`,
    });
    if (!sms.success) console.warn('[payment-sms] Receipt dispatch failed:', sms.error);
  } catch (error) {
    console.error('[payment-sms] Receipt dispatch failed:', error);
  }
}

/**
 * Notify the member about the movement that just committed.
 * Never throws. Safe to await inside a request handler.
 */
export async function notifyMoneyMovement(input: NotifyInput): Promise<NotifyOutcome> {
  try {
    const supabase = serviceClient();
    if (!supabase) {
      return { attempted: false, sent: false, skippedReason: 'server configuration missing' };
    }

    const result = (input.result ?? {}) as Record<string, any>;

    // A replayed request must not notify again. The human already got the
    // first message; a second identical receipt is exactly the "duplicate
    // reminder" the task forbids, in its most confusing form.
    if (result.replayed === true) {
      return { attempted: false, sent: false, skippedReason: 'replayed request' };
    }

    if (result.success !== true) {
      return { attempted: false, sent: false, skippedReason: 'movement did not succeed' };
    }

    if (input.action === 'withdraw') {
      const amount = formatUGX(result.amount);
      const balance = formatUGX(result.new_balance);
      const entry = String(result.journal_entry_id ?? '');
      return dispatch({
        supabase,
        organizationId: input.organizationId,
        memberId: input.memberId,
        eventType: 'WITHDRAWAL_REQUESTED',
        // Keyed on the ledger entry: one message per movement, forever.
        key: `withdraw-sms-${entry || result.idempotency_key}`,
        message: (n) =>
          `Dear ${n}, your withdrawal request of UGX ${amount} was recorded. Mobile money payout is pending. ` +
          `Your SACCO account balance is UGX ${balance}. Ref: ${entry.slice(0, 8).toUpperCase()}.`,
        templateData: (n) => ({
          first_name: n,
          amount,
          new_balance: balance,
          tx_ref: entry.slice(0, 8).toUpperCase(),
        }),
        source: input.source,
      });
    }

    if (input.action === 'loan') {
      const amount = formatUGX(result.principal);
      const loanId = String(result.loan_id ?? '');
      return dispatch({
        supabase,
        organizationId: input.organizationId,
        memberId: input.memberId,
        eventType: 'LOAN_APPLICATION',
        key: `loan-apply-sms-${loanId || result.idempotency_key}`,
        message: (n) =>
          `Dear ${n}, we have received your loan application for UGX ${amount}. ` +
          `You will be notified once it has been reviewed.`,
        templateData: (n) => ({ first_name: n, loan_amount: amount }),
        source: input.source,
      });
    }

    if (input.action === 'repay') {
      const amount = formatUGX(result.amount);
      const principal = formatUGX(result.principal_paid);
      const interest = formatUGX(result.interest_paid);
      const entry = String(result.journal_entry_id ?? '');
      return dispatch({
        supabase,
        organizationId: input.organizationId,
        memberId: input.memberId,
        eventType: result.loan_completed ? 'LOAN_COMPLETED' : 'REPAYMENT_RECEIPT',
        key: `repay-sms-${entry || result.idempotency_key}`,
        message: (n) =>
          result.loan_completed
            ? `Dear ${n}, we have received your final loan repayment of UGX ${amount}. ` +
              `Your loan is now fully paid. Thank you.`
            : `Dear ${n}, we have received your loan repayment of UGX ${amount} ` +
              `(principal ${principal}, interest ${interest}). Your new savings balance is ` +
              `UGX ${formatUGX(result.new_balance)}.`,
        templateData: (n) => ({
          first_name: n,
          amount,
          principal,
          interest,
          new_balance: formatUGX(result.new_balance),
          tx_ref: entry.slice(0, 8).toUpperCase(),
        }),
        source: input.source,
      });
    }

    return { attempted: false, sent: false, skippedReason: `no notification for action ${input.action}` };
  } catch (e) {
    // The outer guard. Reaching here means the inner guards missed something.
    console.error('[money-notifications] notifyMoneyMovement threw (suppressed):', e);
    return { attempted: false, sent: false, error: e instanceof Error ? e.message : 'unknown' };
  }
}

/**
 * Notify a member about an admin loan decision. Called by the admin route
 * after the decision has committed. Never throws.
 */
export async function notifyLoanDecision(params: {
  decision: 'approved' | 'disbursed' | 'rejected';
  organizationId: string;
  memberId: string;
  loanId: string;
  principal: number;
  reason?: string;
}): Promise<NotifyOutcome> {
  try {
    const supabase = serviceClient();
    if (!supabase) return { attempted: false, sent: false, skippedReason: 'server configuration missing' };

    const amount = formatUGX(params.principal);

    if (params.decision === 'approved') {
      return dispatch({
        supabase,
        organizationId: params.organizationId,
        memberId: params.memberId,
        eventType: 'LOAN_APPROVED',
        key: `loan-approved-sms-${params.loanId}`,
        message: (n) =>
          `Dear ${n}, good news: your loan application for UGX ${amount} has been approved. ` +
          `Funds will be credited to your SACCO account shortly.`,
        templateData: (n) => ({ first_name: n, loan_amount: amount }),
        source: 'admin-loans',
      });
    }

    if (params.decision === 'disbursed') {
      return dispatch({
        supabase,
        organizationId: params.organizationId,
        memberId: params.memberId,
        eventType: 'LOAN_DISBURSED',
        key: `loan-disbursed-sms-${params.loanId}`,
        message: (n) =>
          `Dear ${n}, UGX ${amount} has been credited to your SACCO account as your loan. ` +
          `Repayment reminders will follow.`,
        templateData: (n) => ({ first_name: n, loan_amount: amount }),
        source: 'admin-loans',
      });
    }

    return dispatch({
      supabase,
      organizationId: params.organizationId,
      memberId: params.memberId,
      eventType: 'LOAN_REJECTED',
      key: `loan-rejected-sms-${params.loanId}`,
      message: (n) =>
        `Dear ${n}, we are sorry: your loan application for UGX ${amount} was not approved.` +
        (params.reason ? ` Reason: ${params.reason}.` : '') +
        ` Please contact your SACCO for details.`,
      templateData: (n) => ({
        first_name: n,
        loan_amount: amount,
        reason: params.reason || 'not specified',
      }),
      source: 'admin-loans',
    });
  } catch (e) {
    console.error('[money-notifications] notifyLoanDecision threw (suppressed):', e);
    return { attempted: false, sent: false, error: e instanceof Error ? e.message : 'unknown' };
  }
}

// ---------------------------------------------------------------------------
// Loan reminders
// ---------------------------------------------------------------------------

export interface OverdueRow {
  installment_id: string;
  loan_id: string;
  organization_id: string;
  member_id: string;
  due_date: string;
  total_due: number | string;
  paid_total: number | string;
  days_overdue: number | string;
  this_status: string;
  reminder_kind: string;
}

export interface ReminderOutcome {
  sent: number;
  failed: number;
  skipped: number;
  details: Array<{ installmentId: string; result: NotifyOutcome }>;
}

/**
 * Sends one reminder per CLAIMED installment returned by
 * kunity.run_loan_overdue_sweep.
 *
 * The rows are already claimed by the sweep (last_reminded_at was set inside
 * the same statement that returned them), so this function does not need a lock
 * of its own. Its only job is to turn each row into exactly one message, and to
 * never let a failure stop the rest of the batch.
 */
export async function notifyOverdueInstallments(
  supabase: AnyClient,
  rows: OverdueRow[]
): Promise<ReminderOutcome> {
  const outcome: ReminderOutcome = { sent: 0, failed: 0, skipped: 0, details: [] };

  for (const row of rows) {
    try {
      const tenantId = await resolveTenantId(supabase, row.organization_id);
      if (!tenantId) {
        outcome.skipped++;
        outcome.details.push({ installmentId: row.installment_id, result: { attempted: false, sent: false, skippedReason: 'no SMS tenant' } });
        continue;
      }

      const { phone, firstName } = await memberContact(supabase, row.member_id);
      if (!phone) {
        outcome.skipped++;
        outcome.details.push({ installmentId: row.installment_id, result: { attempted: false, sent: false, skippedReason: 'no phone number' } });
        continue;
      }

      const outstanding = Number(row.total_due) - Number(row.paid_total);
      const amount = formatUGX(outstanding > 0 ? outstanding : row.total_due);
      const overdue = row.reminder_kind === 'overdue';
      const dueOn = String(row.due_date);

      const sms = await sendSms({
        tenantId,
        recipientPhone: phone,
        eventType: overdue ? 'LOAN_OVERDUE' : 'LOAN_DUE_SOON',
        // One key per installment per due date. Even if this function were
        // called twice with the same rows, the wallet is debited and the
        // message dispatched once.
        idempotencyKey: `loan-reminder-${row.installment_id}-${dueOn}`,
        message: overdue
          ? `Dear ${firstName}, your loan repayment of UGX ${amount} was due on ${dueOn} ` +
            `and is now ${row.days_overdue} day(s) overdue. Please repay to avoid penalties.`
          : `Dear ${firstName}, a loan repayment of UGX ${amount} is due on ${dueOn}. ` +
            `Please ensure your SACCO account has sufficient funds.`,
        templateData: {
          first_name: firstName,
          amount,
          due_date: dueOn,
          days_overdue: String(row.days_overdue),
        },
      });

      if (sms.success) outcome.sent++;
      else outcome.failed++;

      outcome.details.push({
        installmentId: row.installment_id,
        result: { attempted: true, sent: sms.success, error: sms.error },
      });
    } catch (e) {
      // One bad row must not abort the batch.
      outcome.failed++;
      outcome.details.push({
        installmentId: row.installment_id,
        result: { attempted: true, sent: false, error: e instanceof Error ? e.message : 'unknown' },
      });
    }
  }

  return outcome;
}
